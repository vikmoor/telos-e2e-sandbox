import { asc, inArray, type SQL } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { bigint, integer, jsonb, pgTable, text } from "drizzle-orm/pg-core";

/**
 * Reserved framework table; included in opted-in databases' migration schemas.
 * Submitted jobs and event publications commit or roll back with business data.
 * A worker relays each kind into its durable queue after commit.
 */
export const outboxEntries = pgTable("telos_outbox", {
	/** Becomes the ID of the job or event. */
	id: text("id").primaryKey(),
	operation: text("operation").notNull(),
	/** Enveloped as `{ value }` so a null input is still a non-null column. */
	input: jsonb("input")
		.$type<{
			readonly value: unknown;
			readonly traceparent?: string | undefined;
		}>()
		.notNull(),
	submissionKey: text("submission_key"),
	fingerprint: text("fingerprint").notNull(),
	maxAttempts: integer("max_attempts").notNull(),
	createdAt: bigint("created_at", { mode: "number" }).notNull(),
});

export type OutboxEntry = typeof outboxEntries.$inferSelect;

const BATCH = 100;
export const EVENT_OUTBOX_OPERATION = "telos.events.publish";

/**
 * Relay committed entries in locked batches. Event consumers can write through
 * this transaction so their writes commit with the delete. A job relay can
 * retry the same IDs if interrupted after handoff. Concurrent relays skip each
 * other's locked rows.
 */
export async function relayOutbox(
	db: PgDatabase<PgQueryResultHKT>,
	deliver: (
		entries: readonly OutboxEntry[],
		tx: Pick<PgDatabase<PgQueryResultHKT>, "insert">,
	) => Promise<void>,
	filter?: SQL,
): Promise<number> {
	let moved = 0;
	for (;;) {
		const count = await db.transaction(async (tx) => {
			const entries = await tx
				.select()
				.from(outboxEntries)
				.where(filter)
				.orderBy(asc(outboxEntries.createdAt), asc(outboxEntries.id))
				.limit(BATCH)
				.for("update", { skipLocked: true });
			if (entries.length === 0) return 0;
			await deliver(entries, tx);
			await tx.delete(outboxEntries).where(
				inArray(
					outboxEntries.id,
					entries.map((entry) => entry.id),
				),
			);
			return entries.length;
		});
		moved += count;
		if (count < BATCH) return moved;
	}
}
