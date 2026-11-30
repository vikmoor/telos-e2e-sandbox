import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { database, databaseResourceKey } from "../database/index.ts";
import { bindResource, resetResources } from "../internal/runtime/index.ts";
import { reader } from "./index.ts";

const items = pgTable("items", {
	id: integer("id").primaryKey(),
	label: text("label").notNull(),
});
const schema = { items };
const db = database("Q", { migrations: "./migrations", schema });

const labelOf = reader(
	"LabelOf",
	{ database: db },
	(r) => async (id: number) =>
		r.one(r.db.select().from(items).where(eq(items.id, id)), (row) =>
			row.label.toUpperCase(),
		),
);
const allLabels = reader(
	"AllLabels",
	{ database: db },
	(r) => async () =>
		r.rows(r.db.select().from(items).orderBy(items.id), (row) => row.label),
);

let client: PGlite;
beforeAll(async () => {
	client = new PGlite();
	await client.waitReady;
	await client.exec(
		"create table items (id integer primary key, label text not null)",
	);
	bindResource(databaseResourceKey("Q"), drizzle({ client, schema }));
});
beforeEach(() => client.exec("delete from items"));
afterAll(async () => {
	resetResources();
	await client.close();
});

describe("reader", () => {
	it("maps rows and single rows to the reader's shape", async () => {
		await db.insert(items).values([
			{ id: 1, label: "a" },
			{ id: 2, label: "b" },
		]);
		expect(await allLabels()).toEqual(["a", "b"]);
		expect(await labelOf(2)).toBe("B");
		expect(await labelOf(3)).toBeNull();
	});

	it("sees uncommitted writes from the enclosing unit of work", async () => {
		await db
			.unitOfWork(async () => {
				await db.insert(items).values({ id: 9, label: "pending" });
				expect(await labelOf(9)).toBe("PENDING");
				throw new Error("discard");
			})
			.catch(() => undefined);
		expect(await labelOf(9)).toBeNull();
	});

	it("exposes only the read-only face of the handle", () => {
		reader("NoWrites", { database: db }, (r) => {
			// @ts-expect-error insert is not part of the read-only view
			void r.db.insert;
			// @ts-expect-error execute is not part of the read-only view either
			void r.db.execute;
			return async () => r.db.$count(items);
		});
	});

	it("carries its declaration and accepts a fake", async () => {
		expect(labelOf.kind).toBe("reader");
		expect(labelOf.name).toBe("LabelOf");
		const fake = labelOf.fake(async (id) => `fake-${id}`);
		expect(await fake(1)).toBe("fake-1");
	});
});
