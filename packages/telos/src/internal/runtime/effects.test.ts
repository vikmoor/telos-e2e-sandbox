import { expect, it, vi } from "vitest";
import { api } from "../../api/index.ts";
import {
	afterCommit,
	database,
	databaseResourceKey,
} from "../../database/index.ts";
import { bindResource, resetResources } from "./index.ts";
import { enqueue } from "./invoke.ts";

it("prevents direct command calls and after-commit callbacks from queries", async () => {
	const body = vi.fn(async () => 1);
	const command = api({ mode: "command" }, body);
	const query = api({ mode: "query" }, async () => command());
	await expect(query()).rejects.toThrow(/Query operations cannot/);
	expect(body).not.toHaveBeenCalled();
	await expect(
		api({ mode: "query" }, async () =>
			afterCommit(async () => {
				await body();
			}),
		)(),
	).rejects.toThrow(/Query operations cannot/);
	expect(body).not.toHaveBeenCalled();
});

it("blocks cached database mutation methods while allowing reads and isolated concurrent commands", async () => {
	const write = vi.fn(async () => 1);
	const read = vi.fn(async () => 2);
	const db = database("Effects", { migrations: "./migrations" });
	bindResource(databaseResourceKey("Effects"), { insert: write, select: read });
	const cached = db.insert;
	try {
		const query = api({ mode: "query" }, async () => cached({} as never));
		await expect(query()).rejects.toThrow(/database.insert/);
		expect(write).not.toHaveBeenCalled();
		expect(await api({ mode: "query" }, async () => db.select())()).toBe(2);
		const [allowed, rejected] = await Promise.allSettled([
			api({ mode: "command" }, async () => cached({} as never))(),
			query(),
		]);
		expect(allowed.status).toBe("fulfilled");
		expect(rejected.status).toBe("rejected");
		expect(write).toHaveBeenCalledTimes(1);
	} finally {
		resetResources();
	}
});

it("blocks queue submission from a query before touching the job store", async () => {
	const query = api({ mode: "query" }, async () =>
		enqueue({
			address: "test.write",
			module: "test",
			name: "write",
			mode: "command",
			expose: false,
			fingerprint: "test",
			background: {},
		}),
	);
	await expect(query()).rejects.toThrow(/enqueue background jobs/);
});
