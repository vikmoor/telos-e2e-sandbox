import { asc, inArray } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { bigint, integer, jsonb, pgTable, text } from "drizzle-orm/pg-core";

/**
 * Reserved framework table; included in opted-in databases' migration schemas.
 * A row is a background job submitted inside a unit of work. It commits or
 * rolls back with the business data and is moved to the job queue afterwards.
 */
export const outboxEntries = pgTable("telos_outbox", {
	/** Becomes the job ID, which makes delivery to the queue idempotent. */
	id: text("id").primaryKey(),
	operation: text("operation").notNull(),
	/** Enveloped as `{ value }` so a null input is still a non-null column. */
	input: jsonb("input").$type<{ readonly value: unknown }>().notNull(),
	submissionKey: text("submission_key"),
	fingerprint: text("fingerprint").notNull(),
	maxAttempts: integer("max_attempts").notNull(),
	createdAt: bigint("created_at", { mode: "number" }).notNull(),
});

export type OutboxEntry = typeof outboxEntries.$inferSelect;

const BATCH = 100;

/**
 * Move committed entries to the job queue. Each batch is locked, delivered,
 * and deleted in one transaction; a crash between delivery and delete only
 * delivers the same IDs again, which the queue ignores. Concurrent relays skip
 * each other's locked rows.
 */
export async function relayOutbox(
	db: PgDatabase<PgQueryResultHKT>,
	deliver: (entries: readonly OutboxEntry[]) => Promise<void>,
): Promise<number> {
	let moved = 0;
	for (;;) {
		const count = await db.transaction(async (tx) => {
			const entries = await tx
				.select()
				.from(outboxEntries)
				.orderBy(asc(outboxEntries.createdAt), asc(outboxEntries.id))
				.limit(BATCH)
				.for("update", { skipLocked: true });
			if (entries.length === 0) return 0;
			await deliver(entries);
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
