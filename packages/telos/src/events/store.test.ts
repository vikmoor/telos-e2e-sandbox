import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { database, databaseResourceKey } from "../database/index.ts";
import { outboxEntries } from "../database/outbox.ts";
import { bindResource, resetResources } from "../internal/runtime/index.ts";
import { fail } from "../support/index.ts";
import {
	DEFAULT_RETENTION_DAYS,
	type Delivery,
	EVENTS_RESOURCE,
	subscription,
	topic,
} from "./index.ts";
import { deliveryRecords, eventRecords } from "./schema.ts";
import { EventStore } from "./store.ts";

const db = database("Orders", { migrations: "./migrations", events: true });
const ordered = topic<number>("Ordered", { database: db });
const dbManifest = { databases: [{ name: db.name, events: true }] } as const;
const manifest = {
	...dbManifest,
	topics: [
		{
			name: ordered.name,
			database: db.name,
			retentionDays: ordered.retentionDays,
			payload: { kind: "number" },
		},
	],
	subscriptions: [
		{ name: "Notify", topic: ordered.name, maxAttempts: 2 },
		{ name: "Audit", topic: ordered.name, maxAttempts: 1 },
	],
} as const;
const DAY = 86_400_000;
let client: PGlite;
let now: number;
let store: EventStore;
const notify = vi.fn<(delivery: Delivery<number>) => Promise<void>>();
const audit = vi.fn<(delivery: Delivery<number>) => Promise<void>>();
const handlers = {
	Notify: subscription("Notify", { topic: ordered }, notify),
	Audit: subscription("Audit", { topic: ordered }, audit),
};

beforeAll(async () => {
	client = new PGlite();
	await client.exec(`
		CREATE TABLE orders (id integer PRIMARY KEY);
		CREATE TABLE telos_outbox (
			id text PRIMARY KEY, operation text NOT NULL, input jsonb NOT NULL,
			submission_key text, fingerprint text NOT NULL, max_attempts integer NOT NULL,
			created_at bigint NOT NULL
		);
		CREATE TABLE telos_events (
			id text PRIMARY KEY, topic text NOT NULL, payload jsonb NOT NULL,
			published_at bigint NOT NULL, expires_at bigint NOT NULL
		);
		CREATE TABLE telos_event_deliveries (
			id text PRIMARY KEY, event_id text NOT NULL REFERENCES telos_events(id) ON DELETE CASCADE,
			subscription text NOT NULL, status text NOT NULL, attempts integer NOT NULL,
			max_attempts integer NOT NULL, available_at bigint NOT NULL, lease text, error text
		);
	`);
});

beforeEach(async () => {
	await client.exec(
		"TRUNCATE orders, telos_outbox, telos_events, telos_event_deliveries",
	);
	now = 0;
	notify.mockReset();
	audit.mockReset();
	store = new EventStore(manifest, handlers, () => now);
	bindResource(databaseResourceKey(db.name), drizzle(client));
	bindResource(EVENTS_RESOURCE, store);
});

afterAll(async () => {
	resetResources();
	await client.close();
});

it("requires the owning transaction and rolls publications back with business data", async () => {
	await expect(ordered.publish(1)).rejects.toThrow(
		/active unitOfWork on "Orders"/u,
	);
	await expect(
		db.unitOfWork(async () => {
			await db.execute(sql`INSERT INTO orders VALUES (1)`);
			await ordered.publish(1);
			throw new Error("rolled back");
		}),
	).rejects.toThrow("rolled back");
	expect(
		await db.unitOfWork(async () => {
			await ordered.publish(2);
			return fail("refused");
		}),
	).toEqual(fail("refused"));
	await db.unitOfWork(async () => {
		await db.savepoint(async () => {
			await ordered.publish(3);
			return fail("skip");
		});
	});
	expect(await db.select().from(outboxEntries)).toEqual([]);
	expect((await client.query("SELECT * FROM orders")).rows).toEqual([]);
	expect(await store.drain()).toBe(0);
});

it("recovers committed publications with the snapshotted subscriber identities", async () => {
	const event = await db.unitOfWork(async () => {
		await db.execute(sql`INSERT INTO orders VALUES (1)`);
		return ordered.publish(1);
	});
	expect(await db.select({ id: outboxEntries.id }).from(outboxEntries)).toEqual(
		[{ id: event.id }],
	);
	expect(await db.select().from(eventRecords)).toEqual([]);
	await client.exec(
		"ALTER TABLE telos_event_deliveries ADD CONSTRAINT interrupted CHECK (subscription <> 'Notify')",
	);
	try {
		await expect(store.drain()).rejects.toThrow();
		expect(await db.select().from(eventRecords)).toEqual([]);
		expect(
			await db.select({ id: outboxEntries.id }).from(outboxEntries),
		).toEqual([{ id: event.id }]);
	} finally {
		await client.exec(
			"ALTER TABLE telos_event_deliveries DROP CONSTRAINT interrupted",
		);
	}
	// A subscriber deployed before recovery never receives prior publications implicitly.
	const added = vi.fn();
	const restarted = new EventStore(
		{
			...manifest,
			subscriptions: [
				...manifest.subscriptions,
				{ name: "Added", topic: ordered.name, maxAttempts: 5 },
			],
		},
		{ ...handlers, Added: subscription("Added", { topic: ordered }, added) },
		() => now,
	);
	expect(await restarted.drain()).toBe(2);
	expect(await db.select().from(outboxEntries)).toEqual([]);
	expect(await restarted.drain()).toBe(0);
	expect(added).not.toHaveBeenCalled();

	const replay = await restarted.replay(event.id, "Added");
	expect(await restarted.drain()).toBe(1);
	expect(added).toHaveBeenCalledWith(
		expect.objectContaining({ id: replay?.id, eventId: event.id, payload: 1 }),
	);
});

it("redelivers a lost claim with the same event and delivery identifiers", async () => {
	const event = await db.unitOfWork(() => ordered.publish(7));
	await store.inspect(event.id); // Relay the committed outbox.
	const [original] = await db
		.select()
		.from(deliveryRecords)
		.where(sql`subscription = 'Notify'`);
	expect(original).toBeDefined();
	await db
		.update(deliveryRecords)
		.set({ status: "running", lease: "dead-worker", availableAt: 60_000 })
		.where(sql`subscription = 'Notify'`);
	expect(await store.drain()).toBe(1);
	expect(notify).not.toHaveBeenCalled();
	now = 60_001;
	const restarted = new EventStore(manifest, handlers, () => now);
	expect(await restarted.drain()).toBe(1);
	expect(notify).toHaveBeenCalledWith(
		expect.objectContaining({
			id: original?.id,
			eventId: event.id,
			attempt: 1,
			payload: 7,
		}),
	);
});

it("isolates retry budgets, allows targeted replay, and expires resolved events", async () => {
	notify
		.mockRejectedValueOnce(new Error("first"))
		.mockRejectedValueOnce(new Error("second"));
	const event = await db.unitOfWork(() => ordered.publish(10));
	expect(await store.drain()).toBe(2);
	expect(audit).toHaveBeenCalledTimes(1);
	expect(notify).toHaveBeenCalledTimes(1);
	expect(await store.drain()).toBe(0);
	now = 1000;
	expect(await store.drain()).toBe(1);
	expect(await store.list({ failed: true })).toEqual([
		expect.objectContaining({ id: event.id }),
	]);
	const inspected = await store.inspect(event.id);
	const failed = inspected.deliveries.find(
		({ subscription }) => subscription === "Notify",
	);
	if (!failed) throw new Error("Expected the failed delivery.");
	expect(failed).toMatchObject({
		status: "failed",
		attempts: 2,
		maxAttempts: 2,
		error: "second",
	});
	expect(inspected.deliveries).toContainEqual(
		expect.objectContaining({
			subscription: "Audit",
			status: "succeeded",
			attempts: 1,
		}),
	);
	expect(audit).toHaveBeenCalledTimes(1);
	const replay = await store.replay(event.id, "Audit");
	expect(inspected.deliveries.some(({ id }) => id === replay?.id)).toBe(false);
	await store.drain();
	expect(audit).toHaveBeenLastCalledWith(
		expect.objectContaining({ id: replay?.id, eventId: event.id }),
	);
	expect(notify).toHaveBeenCalledTimes(2);

	expect(ordered.retentionDays).toBe(DEFAULT_RETENTION_DAYS);
	now = 30 * DAY;
	expect(await store.prune()).toBe(0);
	expect(await store.resolveDelivery(failed.id, "retry")).toMatchObject({
		id: failed.id,
		status: "pending",
		attempts: 0,
	});
	expect(await store.drain()).toBe(1);
	expect(await store.prune()).toBe(1);
	await expect(store.replay(event.id, "Audit")).rejects.toThrow(/unavailable/u);
});

it("exhausts and resets each subscriber's budget independently", async () => {
	notify.mockRejectedValueOnce(new Error("notify failed"));
	audit.mockRejectedValueOnce(new Error("audit failed"));
	const event = await db.unitOfWork(() => ordered.publish(12));
	expect(await store.drain()).toBe(2);
	const inspected = await store.inspect(event.id);
	const failed = inspected.deliveries.find(
		({ subscription }) => subscription === "Audit",
	);
	if (!failed) throw new Error("Expected the audit delivery.");
	expect(failed).toMatchObject({
		status: "failed",
		attempts: 1,
		error: "audit failed",
	});
	expect(inspected.deliveries).toContainEqual(
		expect.objectContaining({
			subscription: "Notify",
			status: "pending",
			attempts: 1,
			error: "notify failed",
		}),
	);

	await store.resolveDelivery(failed.id, "retry");
	expect(await store.drain()).toBe(1);
	expect(audit).toHaveBeenLastCalledWith(
		expect.objectContaining({ id: failed.id, attempt: 1 }),
	);
	expect(notify).toHaveBeenCalledTimes(1);
	now = 1000;
	expect(await store.drain()).toBe(1);
	expect(notify).toHaveBeenLastCalledWith(
		expect.objectContaining({ eventId: event.id, attempt: 2 }),
	);
});

it("keeps old events after declaration removal until an operator discards their unresolved deliveries", async () => {
	const event = await db.unitOfWork(() => ordered.publish(11));
	now = 31 * DAY;
	const updated = new EventStore(dbManifest, {}, () => now);
	expect(await updated.prune()).toBe(0);
	const { deliveries } = await updated.inspect(event.id);
	expect(deliveries).toHaveLength(2);
	for (const delivery of deliveries)
		expect(await updated.resolveDelivery(delivery.id, "discard")).toMatchObject(
			{ status: "discarded" },
		);
	expect(await updated.prune()).toBe(1);
});

it("reports and resolves deliveries stranded by a removed subscription", async () => {
	const { id } = await db.unitOfWork(() => ordered.publish(1));
	const updated = new EventStore(
		{
			...manifest,
			subscriptions: manifest.subscriptions.filter(
				({ name }) => name !== "Notify",
			),
		},
		{ Audit: handlers.Audit },
		() => now,
	);
	expect(await updated.drainReport("Audit")).toMatchObject({
		processed: 1,
		handlers: ["Audit"],
	});
	expect(await updated.summary()).toEqual([
		{
			subscription: "Notify",
			topic: "Ordered",
			status: "pending",
			count: 1,
			handler: "stranded",
		},
	]);
	const [delivery] = await updated.deliveries("Notify");
	expect(delivery).toMatchObject({
		eventId: id,
		handler: "stranded",
		nextAttemptAt: null,
		lastError: null,
	});
	if (!delivery) throw new Error("Missing delivery");
	await expect(
		updated.resolveDelivery(delivery.id, "discard", "Audit"),
	).rejects.toThrow(/unavailable/u);
	await expect(
		updated.resolveDelivery(delivery.id, "retry", "Notify"),
	).rejects.toThrow(/no registered handler/u);
	await expect(
		updated.resolveDelivery(delivery.id, "discard", "Notify"),
	).resolves.toMatchObject({ status: "discarded" });
});

it("links a remote HTTP command to committed publication and a retried subscription", async () => {
	const { channel } = await import("node:diagnostics_channel");
	const { command } = await import("../api/index.ts");
	const { createExposedApiSurface } = await import("../internal/http/index.ts");
	const {
		registerRemoteEndpoint,
		registerEndpointLoader,
		setRemoteTransport,
		resetEndpoints,
	} = await import("../internal/runtime/index.ts");
	const { control } = await import("../internal/runtime/control.ts");
	const contract = {
		address: "orders.submit",
		module: "orders",
		name: "submit",
		mode: "command",
		expose: true,
		method: "POST",
		path: "/orders",
		fingerprint: "trace-test",
	} as const;
	const endpoint = command(async () => {
		await db.unitOfWork(() => ordered.publish(42));
	});
	const spans: {
		traceId: string;
		spanId: string;
		parentSpanId?: string;
		kind: string;
		target: string;
		status: string;
	}[] = [];
	const collector = (record: unknown) =>
		spans.push(record as (typeof spans)[number]);
	const stream = channel("telos.trace.span");
	stream.subscribe(collector);
	registerRemoteEndpoint(contract.address, "orders", contract);
	setRemoteTransport(async (_runtime, request) => {
		resetEndpoints();
		registerEndpointLoader(contract.address, async () => endpoint, contract);
		return control(request);
	});
	try {
		notify.mockRejectedValueOnce(new Error("retry"));
		const http = createExposedApiSurface([contract]);
		const response = await http.request("/orders", { method: "POST" });
		expect(response.status).toBeLessThan(300);
		const traceId = response.headers.get("X-Telos-Trace-Id");
		expect(traceId).toMatch(/^[0-9a-f]{32}$/);
		now = 40;
		await store.drain();
		now = 1055;
		await new EventStore(manifest, handlers, () => now).drain();
		const steps = spans.filter((s) => s.traceId === traceId);
		const client = steps.find((s) => s.kind === "runtime.client");
		expect(client).toMatchObject({
			attributes: { destinationRuntime: "orders" },
		});
		expect(
			steps.some(
				(s) => s.kind === "command" && s.parentSpanId === client?.spanId,
			),
		).toBe(true);
		const publish = steps.find((s) => s.kind === "publish");
		expect(publish).toBeDefined();
		expect(steps.filter((s) => s.target === "Notify")).toMatchObject([
			{
				status: "failed",
				attributes: { queueDelayMs: 40 },
				parentSpanId: publish?.spanId,
			},
			{
				status: "ok",
				attributes: { queueDelayMs: 15 },
				parentSpanId: publish?.spanId,
			},
		]);
		expect(
			steps.some((s) => s.kind === "transaction" && s.status === "committed"),
		).toBe(true);
		for (const step of steps.filter((s) => s.kind !== "http"))
			expect(steps.some((s) => s.spanId === step.parentSpanId)).toBe(true);
	} finally {
		stream.unsubscribe(collector);
		setRemoteTransport(undefined);
		resetEndpoints();
	}
});
