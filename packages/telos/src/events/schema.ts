import {
	bigint,
	index,
	integer,
	jsonb,
	pgTable,
	text,
} from "drizzle-orm/pg-core";

export const eventRecords = pgTable(
	"telos_events",
	{
		id: text("id").primaryKey(),
		topic: text("topic").notNull(),
		payload: jsonb("payload")
			.$type<{ value: unknown; traceparent?: string | undefined }>()
			.notNull(),
		publishedAt: bigint("published_at", { mode: "number" }).notNull(),
		expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
	},
	(table) => [index("telos_events_expiry").on(table.expiresAt)],
);

export type DeliveryStatus =
	| "pending"
	| "running"
	| "succeeded"
	| "failed"
	| "discarded";

export const deliveryRecords = pgTable(
	"telos_event_deliveries",
	{
		id: text("id").primaryKey(),
		eventId: text("event_id")
			.notNull()
			.references(() => eventRecords.id, { onDelete: "cascade" }),
		subscription: text("subscription").notNull(),
		status: text("status").$type<DeliveryStatus>().notNull(),
		attempts: integer("attempts").notNull(),
		maxAttempts: integer("max_attempts").notNull(),
		availableAt: bigint("available_at", { mode: "number" }).notNull(),
		lease: text("lease"),
		error: text("error"),
	},
	(table) => [
		index("telos_event_deliveries_event").on(table.eventId),
		index("telos_event_deliveries_work").on(
			table.subscription,
			table.status,
			table.availableAt,
		),
	],
);
