import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { type ApiContract, api } from "../api/index.ts";
import {
	bindResource,
	logger,
	registerEndpointLoader,
	resetEndpoints,
	resetResources,
} from "../internal/runtime/index.ts";
import { enqueue, JOBS_RESOURCE } from "../internal/runtime/invoke.ts";
import { JobStore } from "../jobs/store.ts";
import { fail, ok } from "../support/index.ts";
import {
	DATABASE_META,
	database,
	databaseResourceKey,
	relayOutboxes,
} from "./index.ts";

const db = database("Outbox", { migrations: "./migrations", outbox: true });
const plain = database("Plain", { migrations: "./migrations" });
const contract: ApiContract = {
	address: "shop.announce",
	module: "shop",
	name: "announce",
	mode: "command",
	expose: false,
	background: { mode: "required", maxAttempts: 3 },
	fingerprint: "v1",
	request: {
		kind: "object",
		properties: { order: { schema: { kind: "number" }, optional: false } },
	},
};
let client: PGlite;
let plainClient: PGlite;
let jobsClient: PGlite;
let store: JobStore;
const announced: number[] = [];

beforeAll(async () => {
	client = new PGlite();
	plainClient = new PGlite();
	jobsClient = new PGlite();
	await Promise.all([
		client.waitReady,
		plainClient.waitReady,
		jobsClient.waitReady,
	]);
	expect(db[DATABASE_META].schema).toHaveProperty("telosOutbox");
	await client.exec(
		"CREATE TABLE telos_outbox (id text PRIMARY KEY, operation text NOT NULL, input jsonb NOT NULL, submission_key text, fingerprint text NOT NULL, max_attempts integer NOT NULL, created_at bigint NOT NULL)",
	);
	await client.exec("CREATE TABLE orders (id integer PRIMARY KEY)");
	store = new JobStore(jobsClient);
	await store.initialize();
	store.relay = relayOutboxes;
});
beforeEach(async () => {
	await client.exec("TRUNCATE orders, telos_outbox");
	await store.reset();
	announced.length = 0;
	resetEndpoints();
	resetResources();
	bindResource(databaseResourceKey("Outbox"), drizzle(client));
	bindResource(databaseResourceKey("Plain"), drizzle(plainClient));
	bindResource(JOBS_RESOURCE, store);
	registerEndpointLoader(
		contract.address,
		async () =>
			api(
				{ mode: "command", background: { mode: "required" } },
				async (input: { order: number }) => {
					announced.push(input.order);
				},
			),
		contract,
	);
});
afterAll(async () => {
	resetResources();
	await Promise.all([client.close(), plainClient.close(), jobsClient.close()]);
});

const place = (order: number) =>
	db.execute(sql`INSERT INTO orders VALUES (${order})`);
const pending = async () =>
	(await client.query<{ id: string }>("SELECT id FROM telos_outbox")).rows;

it("commits the job with the data and runs it once the worker drains", async () => {
	const receipt = await db.unitOfWork(async () => {
		await place(1);
		const submitted = await enqueue(contract, { order: 1 });
		// Nothing leaves the transaction before it commits.
		expect(await store.list()).toEqual([]);
		return submitted;
	});
	expect(await pending()).toEqual([]);
	expect(await store.inspect(receipt.id)).toMatchObject({
		status: "pending",
		operation: "shop.announce",
		input: { order: 1 },
	});
	await store.drain();
	expect(announced).toEqual([1]);
});

it("discards the job when the unit of work rolls back", async () => {
	await expect(
		db.unitOfWork(async () => {
			await place(1);
			await enqueue(contract, { order: 1 });
			throw new Error("boom");
		}),
	).rejects.toThrow("boom");
	const rejected = await db.unitOfWork(async () => {
		await place(2);
		await enqueue(contract, { order: 2 });
		return fail("refused");
	});
	expect(rejected).toMatchObject({ ok: false, kind: "refused" });
	await store.drain();
	expect(await pending()).toEqual([]);
	expect(await store.list()).toEqual([]);
	expect(announced).toEqual([]);
});

it("delivers after a crash between the commit and the hand-off", async () => {
	const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
	const accept = vi
		.spyOn(store, "accept")
		.mockRejectedValueOnce(new Error("process died"));
	const receipt = await db.unitOfWork(async () => {
		await place(1);
		return enqueue(contract, { order: 1 });
	});
	accept.mockRestore();
	logged.mockRestore();
	// The order committed; its job is still waiting in the same database.
	expect(await pending()).toEqual([{ id: receipt.id }]);
	expect(await store.list()).toEqual([]);
	await store.drain();
	expect(await pending()).toEqual([]);
	expect(announced).toEqual([1]);
});

it("ignores an entry the queue already has", async () => {
	const entry = {
		id: "5d2e1c1e-0000-4000-8000-000000000001",
		operation: contract.address,
		input: { order: 7 },
		submissionKey: null,
		fingerprint: "v1",
		maxAttempts: 3,
	};
	await store.accept([entry]);
	await store.accept([entry]);
	expect(await store.list()).toHaveLength(1);
	await store.drain();
	await store.accept([entry]);
	await store.drain();
	expect(announced).toEqual([7]);
});

it("keeps one job per submission key", async () => {
	for (const order of [1, 2])
		await db.unitOfWork(async () => {
			await place(order);
			await enqueue(contract, { order: 1 }, { key: "welcome" });
			return ok(order);
		});
	await store.drain();
	expect(announced).toEqual([1]);
});

it("rolls a savepoint's job back with the savepoint", async () => {
	await db.unitOfWork(async () => {
		await place(1);
		await enqueue(contract, { order: 1 });
		await db.savepoint(async () => {
			await enqueue(contract, { order: 2 });
			return fail("skip");
		});
		await db.savepoint(async () => {
			await enqueue(contract, { order: 3 });
		});
	});
	await store.drain();
	expect(announced.sort()).toEqual([1, 3]);
});

it("refuses when the database has no outbox, naming the fix", async () => {
	await expect(
		plain.unitOfWork(() => enqueue(contract, { order: 1 })),
	).rejects.toThrow(/outbox: true/u);
	expect(await store.list()).toEqual([]);
});

it("validates the input before the job enters the transaction", async () => {
	await expect(
		db.unitOfWork(() => enqueue(contract, { order: "bad" })),
	).rejects.toMatchObject({ code: "bad_request" });
	expect(await pending()).toEqual([]);
});
