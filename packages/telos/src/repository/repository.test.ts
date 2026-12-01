import { PGlite } from "@electric-sql/pglite";
import { desc, eq } from "drizzle-orm";
import { integer, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { database, databaseResourceKey } from "../database/index.ts";
import { bindResource, resetResources } from "../internal/runtime/index.ts";
import { contract } from "../testing/contract.ts";
import { repository } from "./index.ts";

const products = pgTable(
	"products",
	{
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		sku: text("sku").notNull(),
		name: text("name").notNull(),
		stock: integer("stock").notNull().default(0),
	},
	(table) => [uniqueIndex("products_sku_unique").on(table.sku)],
);

type Product = {
	readonly id: number;
	readonly sku: string;
	readonly name: string;
	readonly stock: number;
};

const db = database("Shop", { migrations: "./migrations" });

const productRepository = repository("Products", {
	database: db,
	table: products,
	entity: {
		fromRow: (row): Product => ({
			id: row.id,
			sku: row.sku,
			name: row.name,
			stock: row.stock,
		}),
	},
	constraints: { products_sku_unique: { kind: "skuTaken", unique: ["sku"] } },
	methods: (q) => ({
		add: (sku: string) => q.insert({ sku, name: sku }),
		bySku: (sku: string) =>
			q.one(db.select().from(products).where(eq(products.sku, sku))),
		newest: (limit: number) =>
			q.rows(
				db.select().from(products).orderBy(desc(products.id)).limit(limit),
			),
	}),
});

type ProductRepository = typeof productRepository;

let client: PGlite;
beforeAll(async () => {
	client = new PGlite();
	await client.waitReady;
	await client.exec(
		"create table products (id integer primary key generated always as identity, sku text not null, name text not null, stock integer not null default 0); create unique index products_sku_unique on products (sku)",
	);
	bindResource(databaseResourceKey("Shop"), drizzle({ client }));
});
beforeEach(() => client.exec("delete from products"));
afterAll(async () => {
	resetResources();
	await client.close();
});

let nextId = 1;
const fakeProducts = () =>
	productRepository.fake({
		defaults: (values) => ({
			id: nextId++,
			sku: values.sku,
			name: values.name,
			stock: values.stock ?? 0,
		}),
		methods: (store) => ({
			add: (sku: string) => store.insert({ sku, name: sku }),
			bySku: async (sku: string) =>
				store.entities().find((product) => product.sku === sku) ?? null,
			newest: async (limit: number) =>
				store
					.entities()
					.sort((a, b) => b.id - a.id)
					.slice(0, limit),
		}),
	});

const productContract = contract<
	ProductRepository | ReturnType<typeof fakeProducts>
>((repo) => {
	it("inserts and finds by id, mapping rows to entities", async () => {
		const inserted = await repo().insert({ sku: "a", name: "Apple" });
		expect(inserted.ok).toBe(true);
		if (!inserted.ok) return;
		expect(await repo().find(inserted.value.id)).toEqual({
			...inserted.value,
			stock: 0,
		});
	});

	it("returns null for a missing id and false for a missing delete", async () => {
		expect(await repo().find(999)).toBeNull();
		expect(await repo().delete(999)).toBe(false);
	});

	it("surfaces the sku constraint as an outcome on insert and update", async () => {
		const first = await repo().insert({ sku: "a", name: "Apple" });
		expect(first.ok).toBe(true);
		const dup = await repo().insert({ sku: "a", name: "Other" });
		expect(dup).toMatchObject({ ok: false, kind: "skuTaken" });
		const second = await repo().insert({ sku: "b", name: "Banana" });
		if (!second.ok) throw new Error("unexpected");
		expect(await repo().update(second.value.id, { sku: "a" })).toMatchObject({
			ok: false,
			kind: "skuTaken",
		});
	});

	it("preserves mapped entities and constraint outcomes in custom writes", async () => {
		const created = await repo().add("sample");
		if (!created.ok) throw new Error("unexpected constraint");
		expect(created.value.stock).toBe(0);
		const duplicate = await repo().add("sample");
		expect(duplicate).toMatchObject({ ok: false, kind: "skuTaken" });
	});

	it("runs hand-written methods", async () => {
		await repo().insert({ sku: "a", name: "Apple" });
		await repo().insert({ sku: "b", name: "Banana" });
		expect((await repo().bySku("b"))?.name).toBe("Banana");
		expect((await repo().newest(1)).map((product) => product.sku)).toEqual([
			"b",
		]);
		expect(await repo().bySku("zzz")).toBeNull();
	});
});

productContract.verify("drizzle", { create: () => productRepository });
productContract.verify("fake", { create: fakeProducts });

describe("repository inside a unit of work", () => {
	it("joins the transaction and rolls back with it", async () => {
		await db
			.unitOfWork(async () => {
				await productRepository.insert({ sku: "a", name: "Apple" });
				throw new Error("abort");
			})
			.catch(() => undefined);
		expect(await productRepository.bySku("a")).toBeNull();
	});

	it("rejects an unknown id column at declaration time", () => {
		expect(() =>
			repository("Bad", {
				database: db,
				table: products,
				id: "nope" as never,
				entity: { fromRow: (row) => row },
			}),
		).toThrow(/id column "nope"/u);
	});
});
