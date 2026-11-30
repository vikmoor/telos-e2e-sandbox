import { integer, pgTable, text, uuid } from "drizzle-orm/pg-core";

/** One row per time the sales summary was computed, so reports keep their own history apart from the shop's live data. */
export const salesSnapshots = pgTable("sales_snapshots", {
	id: uuid("id").primaryKey().defaultRandom(),
	takenAt: text("taken_at").notNull(),
	placedOrders: integer("placed_orders").notNull(),
	cancelledOrders: integer("cancelled_orders").notNull(),
	revenueCents: integer("revenue_cents").notNull(),
});

export const schema = { salesSnapshots };
