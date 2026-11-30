import { eq, sql } from "drizzle-orm";
import { repository } from "telos/repository";
import { products } from "~shop/database/schema/index.ts";
import { db } from "~shop/database/shop.database.ts";
import type { Product } from "~shop/domain/product.ts";

export const toProduct = (row: typeof products.$inferSelect): Product => ({
	id: row.id,
	sku: row.sku,
	name: row.name,
	priceCents: row.priceCents,
	stock: row.stock,
});

export const productRepository = repository("Products", {
	database: db,
	table: products,
	entity: { fromRow: toProduct },
	constraints: {
		products_sku_unique: { kind: "skuTaken", unique: ["sku"] },
		products_stock_nonnegative: "insufficientStock",
	},
	methods: (q) => ({
		bySku: (sku: string) =>
			q.one(db.select().from(products).where(eq(products.sku, sku))),
		/** Add `delta` to stock. Going below zero surfaces as `insufficientStock`; null means no such product. */
		adjustStock: (id: string, delta: number) =>
			q.guard(() =>
				q.one(
					db
						.update(products)
						.set({ stock: sql`${products.stock} + ${delta}` })
						.where(eq(products.id, id))
						.returning(),
				),
			),
	}),
});

export type ProductRepository = typeof productRepository;
