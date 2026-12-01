import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type DeployedConnection,
	openDeployedDatabase,
} from "../internal/host/deployed.ts";
import { bindResource, resetResources } from "../internal/runtime/index.ts";
import {
	type CoordinationBinding,
	coordinationResourceKey,
	lock,
	rateLimit,
} from "./index.ts";
import { COORDINATION_SQL } from "./schema.ts";
import { bindCoordination } from "./store.ts";

const pgUrl = process.env.TELOS_COORDINATION_TEST_DATABASE_URL;
const backends = ["PGlite", ...(pgUrl ? ["PostgreSQL"] : [])];
describe.each(backends)("coordination against %s", (backend) => {
	let connection: DeployedConnection;
	let directory: string | undefined;
	const app = `coordination-test-${crypto.randomUUID()}`;
	const quota = rateLimit("Quota", { limit: 10, windowMs: 60_000 });
	const single = rateLimit("Single", { limit: 1, windowMs: 60_000 });
	const lease = lock("Lease", { leaseMs: 60_000 });
	const manifest = { rateLimits: [quota, single], locks: [lease] };
	const open = () => {
		const url = backend === "PGlite" ? `pglite://${directory}` : pgUrl;
		assert(url);
		return openDeployedDatabase(url);
	};

	beforeAll(async () => {
		directory = await mkdtemp(join(tmpdir(), "telos-coordination-"));
		connection = await open();
		await connection.migrations.exec(COORDINATION_SQL);
		bindCoordination(connection.migrations, app, manifest);
	}, 20_000);

	afterAll(async () => {
		resetResources();
		if (connection) {
			if (backend === "PostgreSQL") {
				for (const [table, resources] of [
					["telos_rate_limits", [quota, single]],
					["telos_locks", [lease]],
				] as const) {
					for (const resource of resources)
						await connection.migrations.query(
							`delete from ${table} where namespace = $1`,
							[JSON.stringify([app, null, resource.name])],
						);
				}
			}
			await connection.close();
		}
		if (directory) await rm(directory, { recursive: true, force: true });
	});

	it("allows exactly 10 of 100 requests and keeps namespaces independent", async () => {
		const results = await Promise.all(
			Array.from({ length: 100 }, () => quota.consume("same")),
		);
		expect(
			results
				.filter((result) => result.allowed)
				.map((result) => result.remaining)
				.sort(),
		).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
		expect(results.filter((result) => !result.allowed)).toHaveLength(90);
		expect(
			results.every((result) =>
				result.allowed
					? result.retryAfterMs === 0
					: result.remaining === 0 &&
						result.retryAfterMs > 0 &&
						result.retryAfterMs <= 60_000,
			),
		).toBe(true);
		for (const handle of [
			single,
			single.forTenant("a"),
			single.forTenant("b"),
		]) {
			expect(await handle.consume("same")).toEqual({
				allowed: true,
				remaining: 0,
				retryAfterMs: 0,
			});
			expect(await handle.consume("same")).toMatchObject({
				allowed: false,
				remaining: 0,
			});
		}
	});

	it("resets a window at its expiry boundary and can remove expired windows", async () => {
		const expire = () =>
			connection.migrations.query(
				`update telos_rate_limits
			set expires_at = clock_timestamp() where namespace = $1 and tenant = '' and key = 'boundary'`,
				[JSON.stringify([app, null, single.name])],
			);
		expect((await single.consume("boundary")).allowed).toBe(true);
		expect((await single.consume("boundary")).allowed).toBe(false);
		await expire();
		expect(await single.consume("boundary")).toEqual({
			allowed: true,
			remaining: 0,
			retryAfterMs: 0,
		});
		await expire();
		await single.cleanup();
		expect(await single.consume("boundary")).toMatchObject({ allowed: true });
	});

	it("serializes acquisition and rejects expired owners and stale fenced writes", async () => {
		const key = "protected";
		const contenders = await Promise.all(
			Array.from({ length: 20 }, () => lease.tryAcquire(key)),
		);
		const winners = contenders.filter((candidate) => candidate !== undefined);
		expect(winners).toHaveLength(1);
		const first = winners[0];
		assert(first);
		expect(await lease.renew(key, first.ownerToken)).toBe(true);
		expect(await lease.forTenant("a").tryAcquire(key)).toBeDefined();
		expect(await lease.forTenant("b").tryAcquire(key)).toBeDefined();

		await connection.migrations.query(
			`update telos_locks set expires_at = clock_timestamp()
			where namespace = $1 and tenant = '' and key = $2`,
			[JSON.stringify([app, null, lease.name]), key],
		);
		expect(await lease.renew(key, first.ownerToken)).toBe(false);
		expect(await lease.release(key, first.ownerToken)).toBe(false);
		await lease.cleanup();
		const takeovers = await Promise.all(
			Array.from({ length: 20 }, () => lease.tryAcquire(key)),
		);
		const successors = takeovers.filter((candidate) => candidate !== undefined);
		expect(successors).toHaveLength(1);
		const successor = successors[0];
		assert(successor);
		expect(successor.fencingToken).toBeGreaterThan(first.fencingToken);
		expect(await lease.renew(key, first.ownerToken)).toBe(false);
		expect(await lease.release(key, first.ownerToken)).toBe(false);
		expect(await lease.tryAcquire(key)).toBeUndefined();

		// A protected table stores the highest fence seen for the same lock identity.
		await connection.migrations.transaction(async (tx) => {
			await tx.exec(
				"create temporary table protected_value (value text, fence bigint) on commit drop",
			);
			await tx.exec("insert into protected_value values ('initial', 0)");
			const write = (fence: bigint, value: string) =>
				tx.query<{ value: string }>(
					"update protected_value set value = $2, fence = $1 where fence <= $1 returning value",
					[fence.toString(), value],
				);
			expect((await write(successor.fencingToken, "successor")).rows).toEqual([
				{ value: "successor" },
			]);
			expect((await write(first.fencingToken, "stale")).rows).toEqual([]);
		});
		expect(await lease.release(key, successor.ownerToken)).toBe(true);
		expect((await lease.tryAcquire(key))?.fencingToken).toBeGreaterThan(
			successor.fencingToken,
		);
	});

	it("persists windows and fencing across connection reopen", async () => {
		expect((await single.consume("persistent")).allowed).toBe(true);
		const first = await lease.tryAcquire("persistent");
		assert(first);
		expect(await lease.release("persistent", first.ownerToken)).toBe(true);
		await connection.close();
		connection = await open();
		bindCoordination(connection.migrations, app, manifest);
		expect((await single.consume("persistent")).allowed).toBe(false);
		expect(
			(await lease.tryAcquire("persistent"))?.fencingToken,
		).toBeGreaterThan(first.fencingToken);
	});
});

it("preserves a callback failure if releasing its lease also throws", async () => {
	const callbackError = new Error("Protected write failed");
	const releaseError = new Error("Database unavailable");
	const lease = lock("Cleanup", { leaseMs: 1_000 });
	const binding: CoordinationBinding = {
		rateLimit() {
			throw new Error("Unexpected rate limit");
		},
		lock() {
			return {
				async tryAcquire() {
					return { ownerToken: "owner", fencingToken: 1n };
				},
				async renew() {
					return true;
				},
				async release() {
					throw releaseError;
				},
				async cleanup() {},
			};
		},
	};
	bindResource(coordinationResourceKey("lock", lease.name), binding);
	try {
		const scoped = lease.forTenant("org");
		await expect(
			scoped.tryWithLease("report", () => {
				throw callbackError;
			}),
		).rejects.toBe(callbackError);
		await expect(scoped.tryWithLease("report", () => "done")).rejects.toBe(
			releaseError,
		);
	} finally {
		resetResources();
	}
});
