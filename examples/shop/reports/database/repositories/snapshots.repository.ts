import { desc } from "drizzle-orm";
import { clock } from "telos/clock";
import { repository } from "telos/repository";
import { reportsDb } from "~reports/database/reports.database.ts";
import { salesSnapshots } from "~reports/database/schema/index.ts";

export type SalesSnapshot = {
	readonly id: string;
	readonly takenAt: string;
	readonly placedOrders: number;
	readonly cancelledOrders: number;
	readonly revenueCents: number;
};

const toSnapshot = (
	row: typeof salesSnapshots.$inferSelect,
): SalesSnapshot => ({
	id: row.id,
	takenAt: row.takenAt,
	placedOrders: row.placedOrders,
	cancelledOrders: row.cancelledOrders,
	revenueCents: row.revenueCents,
});

export const snapshotRepository = repository("SalesSnapshots", {
	database: reportsDb,
	table: salesSnapshots,
	entity: { fromRow: toSnapshot },
	methods: (q) => ({
		/** Keep the summary as of now. */
		record: async (summary: Omit<SalesSnapshot, "id" | "takenAt">) => {
			const [row] = await reportsDb
				.insert(salesSnapshots)
				.values({ ...summary, takenAt: clock.iso() })
				.returning();
			if (!row) throw new Error("Snapshot insert returned no row");
			return toSnapshot(row);
		},
		latest: () =>
			q.one(
				reportsDb
					.select()
					.from(salesSnapshots)
					.orderBy(desc(salesSnapshots.takenAt))
					.limit(1),
			),
	}),
});
