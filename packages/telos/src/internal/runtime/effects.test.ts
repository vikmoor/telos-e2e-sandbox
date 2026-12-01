import { expect, it, vi } from "vitest";
import { command, query } from "../../api/index.ts";
import {
	afterCommit,
	database,
	databaseResourceKey,
} from "../../database/index.ts";
import { bindResource, resetResources } from "./index.ts";
import { enqueue } from "./invoke.ts";

it("prevents direct command calls and after-commit callbacks from queries", async () => {
	const body = vi.fn(async () => 1);
	const writeCommand = command({}, body);
	const readQuery = query({}, async () => writeCommand());
	await expect(readQuery()).rejects.toThrow(/Query operations cannot/);
	expect(body).not.toHaveBeenCalled();
	await expect(
		query({}, async () =>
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
		const readQuery = query({}, async () => cached({} as never));
		await expect(readQuery()).rejects.toThrow(/database.insert/);
		expect(write).not.toHaveBeenCalled();
		expect(await query({}, async () => db.select())()).toBe(2);
		const [allowed, rejected] = await Promise.allSettled([
			command({}, async () => cached({} as never))(),
			readQuery(),
		]);
		expect(allowed.status).toBe("fulfilled");
		expect(rejected.status).toBe("rejected");
		expect(write).toHaveBeenCalledTimes(1);
	} finally {
		resetResources();
	}
});

it("blocks queue submission from a query before touching the job store", async () => {
	const readQuery = query({}, async () =>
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
	await expect(readQuery()).rejects.toThrow(/enqueue background jobs/);
});
