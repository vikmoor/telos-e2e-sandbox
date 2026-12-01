import { PGlite } from "@electric-sql/pglite";
import {
	afterAll,
	beforeAll,
	beforeEach,
	expect,
	expectTypeOf,
	it,
} from "vitest";
import { type ApiContract, command } from "../api/index.ts";
import {
	registerEndpointLoader,
	resetEndpoints,
} from "../internal/runtime/index.ts";
import { currentJob } from "../jobs/index.ts";
import { JobStore } from "../jobs/store.ts";
import { type RegisteredSchedule, schedule } from "./index.ts";

const client = new PGlite();
const minute = 60_000;
const epoch = Date.parse("2026-01-01T00:00:00Z");
let now = epoch;
const iso = (offset: number) => new Date(epoch + offset * minute).toISOString();
const contract: ApiContract = {
	address: "shop.run",
	module: "shop",
	name: "run",
	mode: "command",
	expose: false,
	background: {},
	fingerprint: "v1",
};
const definition: RegisteredSchedule = {
	id: "shop.restock",
	operation: contract.address,
	everyMs: minute,
};
const worker = (
	entry: RegisteredSchedule = definition,
	environment = "local",
	only?: () => readonly string[],
) =>
	new JobStore(client, () => now, only, { definitions: [entry], environment });

function register(
	handler: () => Promise<unknown> = async () => currentJob()?.scheduledFor,
) {
	const endpoint = command({ background: {} }, handler);
	registerEndpointLoader(contract.address, async () => endpoint, contract);
}

beforeAll(async () => {
	await client.waitReady;
	await worker().initialize();
});
beforeEach(async () => {
	now = epoch;
	await worker().reset();
	resetEndpoints();
	register();
});
afterAll(() => client.close());

it("deduplicates concurrent and repeated ticks, including after restart and pruning", async () => {
	const first = worker();
	const second = worker();
	await Promise.all([
		first.schedules.tick(),
		second.schedules.tick(),
		first.schedules.tick(),
	]);
	await Promise.all([first.drain(), second.drain()]);
	const [job] = await first.list();
	expect(job).toMatchObject({
		id: `shop.restock@${iso(0)}`,
		scheduledFor: iso(0),
		schedule: definition.id,
		status: "succeeded",
		attempts: 1,
		result: iso(0),
	});
	expect(await first.list()).toHaveLength(1);
	now++;
	await first.prune(now);
	const restarted = worker();
	await restarted.schedules.tick();
	expect(await restarted.list()).toEqual([]);
	expect(await restarted.schedules.inspect()).toMatchObject([
		{ jobId: job?.id, status: "submitted" },
	]);
});

it("records overlap while a job is running and skips unobserved downtime slots", async () => {
	let started = () => {};
	let release = () => {};
	const entered = new Promise<void>((resolve) => {
		started = resolve;
	});
	const blocked = new Promise<void>((resolve) => {
		release = resolve;
	});
	register(async () => {
		started();
		await blocked;
	});
	const first = worker();
	const active = first.drain({ maxJobs: 1 });
	await entered;
	try {
		now += minute;
		await worker().schedules.tick();
		expect(await first.schedules.inspect()).toMatchObject([
			{
				scheduledFor: iso(1),
				status: "skipped_overlap",
				skippedAt: iso(1),
				jobId: null,
			},
			{ scheduledFor: iso(0), status: "submitted", jobStatus: "running" },
		]);
	} finally {
		release();
		await active;
	}
	now += 3 * minute;
	await worker().drain();
	expect(
		(await first.schedules.inspect()).map(({ scheduledFor }) => scheduledFor),
	).toEqual([iso(4), iso(1), iso(0)]);
});

it("queues overlap and drains occurrences serially in scheduled order across workers", async () => {
	now += minute / 2;
	const entry = { ...definition, overlap: "queue" as const };
	const first = worker(entry);
	const second = worker(entry);
	let started = () => {};
	let release = () => {};
	const entered = new Promise<void>((resolve) => {
		started = resolve;
	});
	const blocked = new Promise<void>((resolve) => {
		release = resolve;
	});
	const order: unknown[] = [];
	register(async () => {
		order.push(currentJob()?.scheduledFor);
		if (order.length === 1) {
			started();
			await blocked;
		}
	});
	const active = first.drain({ maxJobs: 1 });
	await entered;
	try {
		now += minute / 2;
		expect(await second.drain()).toBe(0);
		now += minute;
		expect(await second.drain()).toBe(0);
		expect(await second.list("pending")).toHaveLength(2);
	} finally {
		release();
		await active;
	}
	await Promise.all([first.drain(), second.drain()]);
	expect(order).toEqual([iso(0), iso(1), iso(2)]);
});

it("previews bounded UTC backfills without work and submits them idempotently", async () => {
	const entry: RegisteredSchedule = {
		id: definition.id,
		operation: definition.operation,
		cron: "*/2 * * * *",
	};
	const first = worker(entry);
	await first.schedules.tick();
	now += 2 * minute;
	await first.schedules.tick();
	now += 5 * minute;
	const preview = await first.schedules.backfill(entry.id, epoch, now, false);
	expect(
		preview.map(({ scheduledFor, status }) => [scheduledFor, status]),
	).toEqual([
		[iso(0), "submitted"],
		[iso(2), "skipped_overlap"],
		[iso(4), "new"],
		[iso(6), "new"],
	]);
	expect(await first.list()).toHaveLength(1);
	await Promise.all(
		[first, worker(entry)].map((store) =>
			store.schedules.backfill(entry.id, epoch, now, true),
		),
	);
	expect(await first.drain()).toBe(4);
	expect(await first.list("succeeded")).toHaveLength(4);
	expect(await first.schedules.inspect()).toContainEqual(
		expect.objectContaining({
			scheduledFor: iso(2),
			status: "submitted",
			source: "backfill",
			skippedAt: iso(2),
		}),
	);
	await expect(
		first.schedules.backfill(entry.id, 0, now, true),
	).rejects.toThrow(/31 days/u);
	await expect(
		first.schedules.backfill(entry.id, now - 3000 * minute, now, true),
	).rejects.toThrow(/1000 occurrences/u);
});

it("honors environment disable and cadence overrides and ticks only owned commands", async () => {
	const entry = {
		...definition,
		environments: { dev: false as const, production: { cron: "2 0 * * *" } },
	};
	const disabled = worker(entry, "dev");
	await disabled.schedules.tick();
	expect(disabled.schedules.list()).toMatchObject([
		{ cadence: false, overridden: true, environment: "dev", nextSlot: null },
	]);
	await expect(
		disabled.schedules.backfill(entry.id, epoch - minute, epoch, true),
	).rejects.toThrow(/disabled/u);
	const owner = worker(entry, "production", () => [contract.address]);
	expect(owner.schedules.list()).toMatchObject([
		{
			cadence: { cron: "2 0 * * *" },
			overridden: true,
			environment: "production",
			nextSlot: iso(2),
		},
	]);
	await expect(owner.schedules.inspect("unknown")).rejects.toThrow(
		/Unknown schedule/u,
	);
	await expect(owner.schedules.inspect(entry.id)).resolves.toEqual([]);
	await owner.schedules.tick();
	now += 2 * minute;
	await worker(entry, "production", () => []).schedules.tick();
	expect(await owner.list()).toEqual([]);
	expect(await owner.drain()).toBe(1);
	expect(await owner.list()).toMatchObject([{ scheduledFor: iso(2) }]);
});

it("skips an interval occurrence when a host starts after its delivery minute", async () => {
	const store = worker({ ...definition, everyMs: 60 * minute });
	now += 15 * minute;
	expect(await store.drain()).toBe(0);
	now += 45 * minute;
	expect(await store.drain()).toBe(1);
	expect(await store.schedules.inspect()).toMatchObject([
		{ scheduledFor: iso(60) },
	]);
});

it("normalizes authoring syntax and requires the command's wire input", () => {
	const refresh = command(
		{ background: {} },
		async (input: { projectId: string }) => input.projectId,
	);
	const noInput = command({ background: {} }, async () => undefined);
	type Options = Parameters<typeof schedule<typeof refresh>>[1];
	type NoInputOptions = Parameters<typeof schedule<typeof noInput>>[1];
	expectTypeOf<{
		command: typeof refresh;
		every: "15 minutes";
	}>().not.toExtend<Options>();
	expectTypeOf<{
		command: typeof refresh;
		every: "15 minutes";
		input: { projectId: number };
	}>().not.toExtend<Options>();
	expectTypeOf<{
		command: typeof noInput;
		every: "15 minutes";
		input: { projectId: string };
	}>().not.toExtend<NoInputOptions>();
	expect(
		schedule("refresh", {
			command: refresh,
			every: "15 minutes",
			input: { projectId: "purposa" },
			environments: { staging: { every: "2 hours" } },
		}),
	).toMatchObject({
		everyMs: 900_000,
		environments: { staging: { everyMs: 7_200_000 } },
	});
	expect(() =>
		schedule("refresh", { command: noInput, every: "0 minutes" }),
	).toThrow(/60000/u);
});
