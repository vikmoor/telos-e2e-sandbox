import { relations, sql } from "drizzle-orm";
import {
	check,
	integer,
	pgTable,
	text,
	timestamp,
	uuid,
} from "drizzle-orm/pg-core";
import { products } from "./products.ts";

export const orders = pgTable("orders", {
	id: uuid("id").primaryKey().defaultRandom(),
	customerEmail: text("customer_email").notNull(),
	status: text("status", { enum: ["placed", "cancelled"] })
		.notNull()
		.default("placed"),
	totalCents: integer("total_cents").notNull(),
	createdAt: timestamp("created_at", {
		withTimezone: true,
		mode: "string",
	}).notNull(),
});

export const orderLines = pgTable(
	"order_lines",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		orderId: uuid("order_id")
			.notNull()
			.references(() => orders.id, { onDelete: "cascade" }),
		productId: uuid("product_id")
			.notNull()
			.references(() => products.id),
		quantity: integer("quantity").notNull(),
		unitPriceCents: integer("unit_price_cents").notNull(),
	},
	(table) => [
		check("order_lines_quantity_positive", sql`${table.quantity} > 0`),
	],
);

export const ordersRelations = relations(orders, ({ many }) => ({
	lines: many(orderLines),
}));

export const orderLinesRelations = relations(orderLines, ({ one }) => ({
	order: one(orders, { fields: [orderLines.orderId], references: [orders.id] }),
}));
