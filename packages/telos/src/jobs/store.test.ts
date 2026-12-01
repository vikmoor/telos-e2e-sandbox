import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
	type AnyApiEndpoint,
	type ApiContract,
	command,
	fail,
	ok,
} from "../api/index.ts";
import {
	bindResource,
	createModuleClient,
	registerEndpointLoader,
	resetEndpoints,
	resetResources,
} from "../internal/runtime/index.ts";
import {
	captureInvocation,
	enqueue,
	execute,
	JOBS_RESOURCE,
} from "../internal/runtime/invoke.ts";
import { currentJob } from "./index.ts";
import { JobStore } from "./store.ts";

const client = new PGlite();
let now = 1_000_000;
const store = new JobStore(client, () => now);
const contract: ApiContract = {
	address: "shop.restock",
	module: "shop",
	name: "restock",
	mode: "command",
	expose: false,
	background: { maxAttempts: 3 },
	fingerprint: "v1",
	request: {
		kind: "object",
		properties: { quantity: { schema: { kind: "number" }, optional: false } },
	},
};
function register(endpoint: AnyApiEndpoint, metadata = contract) {
	registerEndpointLoader(metadata.address, async () => endpoint, metadata);
}
beforeAll(async () => {
	await client.waitReady;
	await store.initialize();
});
beforeEach(async () => {
	await store.reset();
	resetEndpoints();
	resetResources();
	now = 1_000_000;
	bindResource(JOBS_RESOURCE, store);
});
afterAll(() => client.close());

it("validates at acceptance and execution, without executing during enqueue", async () => {
	let calls = 0;
	const endpoint = command(
		{ background: {} },
		async (input: { quantity: number }) => {
			calls++;
			return input.quantity;
		},
	);
	register(endpoint);
	await expect(enqueue(contract, { quantity: "bad" })).rejects.toMatchObject({
		code: "bad_request",
	});
	expect(await store.list()).toEqual([]);
	const receipt = await enqueue(contract, { quantity: 3 });
	expect(calls).toBe(0);
	expect(await store.drain()).toBe(1);
	expect(await store.inspect(receipt.id)).toMatchObject({
		status: "succeeded",
		result: 3,
		attempts: 1,
	});
	expect(calls).toBe(1);
});

it("deduplicates concurrent submissions and rejects conflicting payloads", async () => {
	register(command({}, async () => 1));
	const receipts = await Promise.all(
		Array.from({ length: 5 }, () =>
			enqueue(contract, { quantity: 2 }, { key: "shipment-1" }),
		),
	);
	expect(new Set(receipts.map((r) => r.id)).size).toBe(1);
	await expect(
		enqueue(contract, { quantity: 3 }, { key: "shipment-1" }),
	).rejects.toMatchObject({ code: "conflict" });
	expect(await store.list()).toHaveLength(1);
});

it("retries unexpected failures with backoff and exposes job context", async () => {
	let calls = 0;
	register(
		command({}, async () => {
			calls++;
			expect(currentJob()?.attempt).toBe(calls);
			if (calls < 3) throw new Error("offline");
			return "done";
		}),
	);
	const receipt = await enqueue(contract, { quantity: 1 });
	await store.drain();
	expect(calls).toBe(1);
	await store.drain();
	expect(calls).toBe(1);
	await store.drain({ includeDelayed: true });
	expect(await store.inspect(receipt.id)).toMatchObject({
		status: "succeeded",
		attempts: 3,
		result: "done",
	});
	expect(currentJob()).toBeUndefined();
});

it("terminates declared business rejections even when mapped to HTTP 503", async () => {
	register(
		command({ errors: { unavailable: 503 } }, async () => fail("unavailable")),
	);
	const receipt = await enqueue(contract, { quantity: 1 });
	await store.drain({ includeDelayed: true });
	expect(await store.inspect(receipt.id)).toMatchObject({
		status: "failed",
		attempts: 1,
		error: { code: "unavailable" },
	});
	register(command({}, async () => ok("recovered")));
	await store.retry(receipt.id);
	await store.drain();
	expect(await store.inspect(receipt.id)).toMatchObject({
		status: "succeeded",
		result: "recovered",
	});
	await expect(store.retry(receipt.id)).rejects.toMatchObject({
		code: "conflict",
	});
});

it("does not execute an old job against a changed contract", async () => {
	register(command({}, async () => 1));
	const receipt = await enqueue(contract, { quantity: 1 });
	register(
		command({}, async () => {
			throw new Error("must not execute");
		}),
		{ ...contract, fingerprint: "v2" },
	);
	await store.drain({ includeDelayed: true });
	expect(await store.inspect(receipt.id)).toMatchObject({
		status: "failed",
		attempts: 1,
		error: { code: "contract_changed" },
	});
});

it("recovers an expired lease but exhausts repeated worker crashes", async () => {
	register(command({}, async () => "recovered"));
	const receipt = await enqueue(contract, { quantity: 1 });
	await client.query(
		"update telos_jobs set status='running', attempts=1, lease_until=$1, lease_token='dead'",
		[now + 100],
	);
	expect(await store.drain()).toBe(0);
	now += 101;
	const { channel } = await import("node:diagnostics_channel");
	const spans = channel("telos.trace.span");
	const capture = vi.fn();
	spans.subscribe(capture);
	try {
		await store.drain();
		expect(capture.mock.calls.map(([span]) => span)).toContainEqual(
			expect.objectContaining({
				kind: "job.attempt",
				attributes: expect.objectContaining({ queueDelayMs: 1 }),
			}),
		);
	} finally {
		spans.unsubscribe(capture);
	}
	expect(await store.inspect(receipt.id)).toMatchObject({
		status: "succeeded",
		attempts: 2,
	});
	const doomed = await enqueue(contract, { quantity: 2 });
	await client.query(
		"update telos_jobs set status='running', attempts=3, lease_until=$2 where id=$1",
		[doomed.id, now - 1],
	);
	await store.drain();
	expect(await store.inspect(doomed.id)).toMatchObject({
		status: "failed",
		error: { code: "lease_expired" },
	});
});

it("claims jobs exclusively across simultaneous drains", async () => {
	let calls = 0;
	register(
		command({}, async () => {
			calls++;
			return calls;
		}),
	);
	await enqueue(contract, { quantity: 1 });
	await Promise.all([store.drain(), new JobStore(client, () => now).drain()]);
	expect(calls).toBe(1);
});

it("preserves wire input so schema transforms are applied once per execution", async () => {
	register(
		command(
			{
				input: {
					"~standard": {
						version: 1,
						vendor: "test",
						validate: (input: unknown) => ({
							value: { quantity: (input as { quantity: number }).quantity + 1 },
						}),
					},
				},
			},
			async (input) => input.quantity,
		),
	);
	const receipt = await enqueue(contract, { quantity: 2 });
	await store.drain();
	expect(await store.inspect(receipt.id)).toMatchObject({ result: 3 });
});

it("provides enqueue only for enabled generated clients, including no-input operations", async () => {
	const endpoint = command({ background: {} }, async () => 42);
	const { request: _request, ...noInput } = contract;
	register(endpoint, noInput);
	const callable = createModuleClient<typeof endpoint, true>(noInput);
	expect(await callable()).toBe(42);
	const receipt = await callable.enqueue({ key: "once" });
	expect(await callable.enqueue({ key: "once" })).toEqual(receipt);
	const plain = createModuleClient<typeof endpoint>({
		...noInput,
		background: undefined,
	} as unknown as ApiContract);
	expect("enqueue" in plain).toBe(false);
});

it("distinguishes invalid inputs, business failures and unexpected execution errors", async () => {
	register(command({ errors: { missing: 404 } }, async () => fail("missing")));
	expect(
		await captureInvocation(() => execute(contract, { quantity: "x" })),
	).toMatchObject({ ok: false, kind: "invalid" });
	expect(
		await captureInvocation(() => execute(contract, { quantity: 2 })),
	).toMatchObject({ ok: false, kind: "rejected" });
	register(
		command({}, async () => {
			throw new Error("broken");
		}),
	);
	expect(
		await captureInvocation(() => execute(contract, { quantity: 2 })),
	).toMatchObject({ ok: false, kind: "failed" });
});

it("retains jobs across store instances and prunes only terminal records", async () => {
	register(command({}, async () => 1));
	const done = await enqueue(contract, { quantity: 1 });
	await store.drain();
	await enqueue(contract, { quantity: 2 });
	now++;
	const reopened = new JobStore(client, () => now);
	expect(await reopened.inspect(done.id)).toMatchObject({
		status: "succeeded",
	});
	expect(await reopened.prune(now)).toBe(1);
	expect(await reopened.list()).toHaveLength(1);
});

it("fences a stale worker's completion after another worker recovers its lease", async () => {
	let started = () => {};
	let release = () => {};
	const entered = new Promise<void>((resolve) => {
		started = resolve;
	});
	const blocked = new Promise<void>((resolve) => {
		release = resolve;
	});
	let calls = 0;
	register(
		command({}, async () => {
			calls++;
			if (calls === 1) {
				started();
				await blocked;
				return "stale";
			}
			return "current";
		}),
	);
	const receipt = await enqueue(contract, { quantity: 1 });
	const oldWorker = store.drain({ maxJobs: 1 });
	await entered;
	now += 120_001;
	await new JobStore(client, () => now).drain({ maxJobs: 1 });
	release();
	await oldWorker;
	expect(await store.inspect(receipt.id)).toMatchObject({
		status: "succeeded",
		attempts: 2,
		result: "current",
	});
});

it("requires enqueue for required commands but lets the worker execute them", async () => {
	let calls = 0;
	const endpoint = command(
		{ background: { mode: "required" } },
		async () => ++calls,
	);
	const required = { ...contract, background: { mode: "required" as const } };
	register(endpoint, required);
	await expect(execute(required, { quantity: 1 })).rejects.toMatchObject({
		code: "queue_required",
		status: 409,
	});
	await expect(endpoint()).rejects.toMatchObject({ code: "queue_required" });
	const callable = createModuleClient<typeof endpoint, "required">(required);
	expect(callable.enqueue).toBeTypeOf("function");
	expect(calls).toBe(0);
	const receipt = await enqueue(required, { quantity: 1 });
	await store.drain();
	expect(calls).toBe(1);
	expect(await store.inspect(receipt.id)).toMatchObject({
		status: "succeeded",
		result: 1,
	});
});

it("does not grant nested direct calls permission to bypass a required queue", async () => {
	const nested = command(
		{ background: { mode: "required" } },
		async () => "must not run",
	);
	register(command({ background: {} }, async () => nested()));
	const receipt = await enqueue(contract, { quantity: 1 });
	await store.drain();
	expect(await store.inspect(receipt.id)).toMatchObject({
		status: "failed",
		attempts: 1,
		error: { code: "queue_required" },
	});
});

it("rejects required commands at the HTTP boundary even with an invalid manually constructed route", async () => {
	const { createExposedApiSurface } = await import("../internal/http/index.ts");
	const endpoint = command(
		{ background: { mode: "required" } },
		async () => "must not run",
	);
	const required = { ...contract, background: { mode: "required" as const } };
	register(endpoint, required);
	const http = createExposedApiSurface([
		{ ...required, expose: true, method: "POST", path: "/required" },
	]);
	const response = await http.request("/required", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ quantity: 1 }),
	});
	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({
		error: { code: "queue_required" },
	});
	expect(() =>
		command(
			{
				background: { mode: "required" },
				http: { method: "POST", path: "/required" },
			},
			async () => 1,
		),
	).toThrow(/cannot expose/);
});

it("claims only the operations a worker may run, leaving the rest for the runtime that holds them", async () => {
	const ran: string[] = [];
	const endpoint = command(
		{ background: { maxAttempts: 3 } },
		async (input: { quantity: number }) => {
			ran.push(`restock ${input.quantity}`);
		},
	);
	register(endpoint);
	const other = { ...contract, address: "reports.rebuild", module: "reports" };
	register(endpoint, other);
	await store.enqueue(contract, { quantity: 1 });
	await store.enqueue(other, { quantity: 2 });
	const mine = new JobStore(
		client,
		() => now,
		() => ["shop.restock"],
	);
	expect(await mine.drain()).toBe(1);
	expect(ran).toEqual(["restock 1"]);
	expect((await store.list("pending")).map((job) => job.operation)).toEqual([
		"reports.rebuild",
	]);
	// A worker with no limit runs what is left.
	expect(await store.drain()).toBe(1);
	expect(ran).toEqual(["restock 1", "restock 2"]);
});

it("uses request-only jobFingerprint so HTTP or error-table changes do not strand queued jobs", async () => {
	const v1: ApiContract = {
		...contract,
		fingerprint: "contract-v1-array-errors",
		jobFingerprint: "job-req-v1",
	};
	const v2: ApiContract = {
		...contract,
		expose: true,
		method: "POST",
		path: "/restock",
		errors: { outOfStock: { status: 409 } },
		fingerprint: "contract-v2-exposed-with-statuses",
		jobFingerprint: "job-req-v1",
	};
	register(
		command({ background: {} }, async () => "ok"),
		v1,
	);
	const receipt = await enqueue(v1, { quantity: 4 });
	register(
		command({ background: {} }, async () => "ok-v2"),
		v2,
	);
	await store.drain();
	expect(await store.inspect(receipt.id)).toMatchObject({
		status: "succeeded",
		result: "ok-v2",
	});
});

it("fails an old queued job with contract_changed after moving an operation, and succeeds if retained for drain", async () => {
	const delivered: number[] = [];
	const oldContract: ApiContract = {
		...contract,
		address: "shop.announceOrder",
		module: "shop",
		name: "announceOrder",
		background: { mode: "required", maxAttempts: 8 },
		fingerprint: "announce-v1",
		jobFingerprint: "announce-job-v1",
	};
	const movedContract: ApiContract = {
		...oldContract,
		address: "notifications.announceOrder",
		module: "notifications",
		fingerprint: "announce-moved",
		jobFingerprint: "announce-moved-job",
	};
	const handler = command(
		{ background: { mode: "required", maxAttempts: 8 } },
		async (input: { quantity: number }) => {
			delivered.push(input.quantity);
		},
	);
	register(handler, oldContract);
	const receipt = await enqueue(oldContract, { quantity: 7 });

	// Moving the operation without retaining the old address fails the pending job cleanly.
	resetEndpoints();
	register(handler, movedContract);
	await store.drain({ includeDelayed: true });
	expect(await store.inspect(receipt.id)).toMatchObject({
		status: "failed",
		error: { code: "contract_changed" },
	});

	// Retaining the old operation during rollout lets the queued job drain safely.
	register(handler, oldContract);
	await store.retry(receipt.id);
	await store.drain();
	expect(await store.inspect(receipt.id)).toMatchObject({
		status: "succeeded",
	});
	expect(delivered).toEqual([7]);
});
