import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { API_META, type ApiContract, fail, ok } from "../api/index.ts";
import {
	bindResource,
	createModuleClient,
	registerEndpointLoader,
	resetResources,
} from "../internal/runtime/index.ts";
import {
	afterCommit,
	database,
	databaseResourceKey,
	isUniqueViolation,
} from "./index.ts";

const items = pgTable("items", {
	id: integer("id").primaryKey(),
	slug: text("slug").notNull().unique(),
});
const db = database("Test", { migrations: "./migrations", schema: { items } });
let client: PGlite;

beforeAll(async () => {
	client = new PGlite();
	await client.waitReady;
	await client.exec(
		"create table items (id integer primary key, slug text not null unique)",
	);
	bindResource(
		databaseResourceKey("Test"),
		drizzle({ client, schema: { items } }),
	);
});
beforeEach(() => client.exec("delete from items"));
afterAll(async () => {
	resetResources();
	await client.close();
});

const count = async () =>
	(await db.select({ n: sql<number>`count(*)::int` }).from(items))[0]?.n;

describe("unitOfWork", () => {
	it("commits when the function returns", async () => {
		const result = await db.unitOfWork(async () => {
			await db.insert(items).values({ id: 1, slug: "a" });
			return "done";
		});
		expect(result).toBe("done");
		expect(await count()).toBe(1);
	});

	it("rolls back every statement when the function throws", async () => {
		await expect(
			db.unitOfWork(async () => {
				await db.insert(items).values({ id: 1, slug: "a" });
				await db.insert(items).values({ id: 2, slug: "b" });
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(await count()).toBe(0);
	});

	it("joins the open transaction when nested", async () => {
		await expect(
			db.unitOfWork(async () => {
				await db.insert(items).values({ id: 1, slug: "a" });
				await db.unitOfWork(async () => {
					await db.insert(items).values({ id: 2, slug: "b" });
				});
				throw new Error("outer fails");
			}),
		).rejects.toThrow("outer fails");
		expect(await count()).toBe(0);
	});

	it("rolls back and returns the outcome when the function returns fail()", async () => {
		const outcome = await db.unitOfWork(async () => {
			await db.insert(items).values({ id: 1, slug: "a" });
			return fail("notEnough");
		});
		expect(outcome).toMatchObject({ ok: false, kind: "notEnough" });
		expect(await count()).toBe(0);
	});

	it("commits when the function returns ok()", async () => {
		const outcome = await db.unitOfWork(async () => {
			await db.insert(items).values({ id: 1, slug: "a" });
			return ok("saved");
		});
		expect(outcome).toEqual({ ok: true, value: "saved" });
		expect(await count()).toBe(1);
	});

	it("exposes the relational query API through the declared schema", async () => {
		await db.insert(items).values({ id: 7, slug: "seven" });
		expect(await db.query.items.findFirst()).toEqual({ id: 7, slug: "seven" });
	});
});

describe("afterCommit", () => {
	it("runs callbacks after the outermost commit, in order", async () => {
		const log: string[] = [];
		await db.unitOfWork(async () => {
			await afterCommit(() => {
				log.push("first");
			});
			await db.unitOfWork(async () => {
				await afterCommit(() => {
					log.push("second");
				});
			});
			log.push("inside");
		});
		expect(log).toEqual(["inside", "first", "second"]);
	});

	it("drops callbacks when the unit of work returns fail()", async () => {
		let ran = false;
		await db.unitOfWork(async () => {
			await afterCommit(() => {
				ran = true;
			});
			return fail("nope");
		});
		expect(ran).toBe(false);
	});

	it("drops callbacks when the unit of work rolls back", async () => {
		let ran = false;
		await db
			.unitOfWork(async () => {
				await afterCommit(() => {
					ran = true;
				});
				throw new Error("nope");
			})
			.catch(() => undefined);
		expect(ran).toBe(false);
	});

	it("runs immediately outside a unit of work", async () => {
		let ran = false;
		await afterCommit(() => {
			ran = true;
		});
		expect(ran).toBe(true);
	});

	it("logs, rather than throws, when a callback fails", async () => {
		await expect(
			db.unitOfWork(async () => {
				await afterCommit(() => {
					throw new Error("webhook down");
				});
			}),
		).resolves.toBeUndefined();
	});
});

describe("module calls inside a unit of work", () => {
	it("are rejected by the generated client", async () => {
		const contract: ApiContract = {
			address: "other.thing",
			module: "other",
			name: "thing",
			mode: "query",
			expose: false,
			fingerprint: "x",
		};
		const endpoint = Object.assign(async () => "ok", {
			[API_META]: { mode: "query" as const },
		});
		registerEndpointLoader("other.thing", async () => endpoint);
		const client = createModuleClient<() => Promise<string>>(contract);
		await expect(client()).resolves.toBe("ok");
		await expect(db.unitOfWork(() => client())).rejects.toThrow(
			/inside a unit of work/u,
		);
	});
});

describe("isUniqueViolation", () => {
	it("recognizes a named unique constraint through Drizzle's error wrapper", async () => {
		await db.insert(items).values({ id: 1, slug: "dup" });
		const error = await db
			.insert(items)
			.values({ id: 2, slug: "dup" })
			.catch((caught: unknown) => caught);
		expect(isUniqueViolation(error)).toBe(true);
		expect(isUniqueViolation(error, "items_slug_key")).toBe(true);
		expect(isUniqueViolation(error, "other")).toBe(false);
		expect(isUniqueViolation(new Error("plain"))).toBe(false);
	});
});
