import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { api } from "../api/index.ts";
import { bindResource, resetResources } from "../internal/runtime/index.ts";
import { fail, ok } from "../support/index.ts";
import { stableJson } from "./idempotency.ts";
import {
	afterCommit,
	DATABASE_META,
	database,
	databaseResourceKey,
} from "./index.ts";

const db = database("Idempotency", {
	migrations: "./migrations",
	idempotency: true,
});
let client: PGlite;
const options = (input: unknown = { a: 1, b: 2 }, operation = "adjust") => ({
	idempotency: { operation, key: "same-request", input },
});
beforeAll(async () => {
	client = new PGlite();
	await client.waitReady;
	expect(db[DATABASE_META].schema).toHaveProperty("telosIdempotency");
	await client.exec(
		"CREATE TABLE telos_idempotency (operation text NOT NULL, request_key text NOT NULL, input jsonb NOT NULL, result jsonb, PRIMARY KEY (operation, request_key))",
	);
	await client.exec("CREATE TABLE effects (value integer NOT NULL)");
	bindResource(databaseResourceKey("Idempotency"), drizzle(client));
});
beforeEach(() => client.exec("TRUNCATE effects, telos_idempotency"));
afterAll(async () => {
	resetResources();
	await client.close();
});
const change = async () => {
	await db.execute(sql`INSERT INTO effects VALUES (1)`);
	return ok({ changed: true });
};
const count = async () =>
	(
		await client.query<{ count: number }>(
			"SELECT count(*)::int AS count FROM effects",
		)
	).rows[0]?.count;

it("includes the ledger schema and replays canonical input without rerunning effects", async () => {
	const callback = vi.fn();
	const body = vi.fn(async () => {
		await afterCommit(callback);
		return change();
	});
	expect(await db.unitOfWork(options(), body)).toEqual(ok({ changed: true }));
	expect(await db.unitOfWork(options({ b: 2, a: 1 }), body)).toEqual(
		ok({ changed: true }),
	);
	expect(body).toHaveBeenCalledTimes(1);
	expect(callback).toHaveBeenCalledTimes(1);
	expect(await count()).toBe(1);
	expect(await db.unitOfWork(options({ a: 2 }), body)).toMatchObject({
		ok: false,
		kind: "idempotencyConflict",
	});
	expect(body).toHaveBeenCalledTimes(1);
	await db.unitOfWork(options(undefined, "other"), body);
	expect(await count()).toBe(2);
});

it("does not consume keys or callbacks on business failures or exceptions", async () => {
	const callback = vi.fn();
	await expect(
		db.unitOfWork(options(), async () => {
			await change();
			await afterCommit(callback);
			throw new Error("failed");
		}),
	).rejects.toThrow("failed");
	expect(
		await db.unitOfWork(options(), async () => {
			await change();
			await afterCommit(callback);
			return fail("unavailable");
		}),
	).toMatchObject({ kind: "unavailable" });
	expect(await count()).toBe(0);
	expect(callback).not.toHaveBeenCalled();
	expect(await db.unitOfWork(options(), change)).toEqual(ok({ changed: true }));
	expect(await count()).toBe(1);
});

it("supports null results and rolls back non-JSON results", async () => {
	expect(await db.unitOfWork(options(), async () => null)).toBeNull();
	expect(await db.unitOfWork(options(), async () => 123)).toBeNull();
	await expect(
		db.unitOfWork(options({}, "invalid"), async () => {
			await change();
			return new Date();
		}),
	).rejects.toThrow(/JSON/);
	expect(await count()).toBe(0);
	expect(await db.unitOfWork(options({}, "invalid"), change)).toEqual(
		ok({ changed: true }),
	);
});

it("rejects queries, missing opt-in, and nested idempotent boundaries before effects", async () => {
	const body = vi.fn(change);
	await expect(
		api({ mode: "query" }, () => db.unitOfWork(options(), body))(),
	).rejects.toThrow(/Query/);
	await expect(
		db.unitOfWork(() => db.unitOfWork(options(), body)),
	).rejects.toThrow(/outermost/);
	const disabled = database("Disabled", { migrations: "./migrations" });
	await expect(disabled.unitOfWork(options(), body)).rejects.toThrow(
		/Enable idempotency/,
	);
	expect(body).not.toHaveBeenCalled();
});

it("rejects lossy JSON input", () => {
	const cycle: unknown[] = [];
	cycle.push(cycle);
	for (const value of [
		undefined,
		NaN,
		Infinity,
		1n,
		new Date(),
		{ value: undefined },
		cycle,
		Array(2),
	])
		expect(() => stableJson(value)).toThrow();
	expect(stableJson({ b: [2, 1], a: null })).toBe('{"a":null,"b":[2,1]}');
});

it("rejects an application schema that shadows the framework ledger", () => {
	expect(() =>
		database("Collision", {
			migrations: "./migrations",
			idempotency: true,
			schema: { telosIdempotency: {} },
		}),
	).toThrow(/reserved/);
});
