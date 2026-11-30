import { sql } from "drizzle-orm";
import {
	check,
	integer,
	pgTable,
	text,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";

export const products = pgTable(
	"products",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		sku: text("sku").notNull(),
		name: text("name").notNull(),
		priceCents: integer("price_cents").notNull(),
		stock: integer("stock").notNull().default(0),
	},
	(table) => [
		uniqueIndex("products_sku_unique").on(table.sku),
		check("products_stock_nonnegative", sql`${table.stock} >= 0`),
	],
);
