import { and, eq } from "drizzle-orm";
import { clock } from "telos/clock";
import { repository } from "telos/repository";
import { orderLines, orders } from "~shop/database/schema/index.ts";
import { db } from "~shop/database/shop.database.ts";
import type { Order, OrderLine, OrderSummary } from "~shop/domain/order.ts";

export const toOrderSummary = (
	row: typeof orders.$inferSelect,
): OrderSummary => ({
	id: row.id,
	customerEmail: row.customerEmail,
	status: row.status,
	totalCents: row.totalCents,
	createdAt: row.createdAt,
});

export const orderRepository = repository("Orders", {
	database: db,
	table: orders,
	entity: { fromRow: toOrderSummary },
	methods: () => ({
		/** Claim the placed -> cancelled transition before restoring any inventory. */
		cancelIfPlaced: async (id: string): Promise<Order | null> => {
			const [row] = await db
				.update(orders)
				.set({ status: "cancelled" })
				.where(and(eq(orders.id, id), eq(orders.status, "placed")))
				.returning();
			if (!row) return null;
			const lines = await db
				.select()
				.from(orderLines)
				.where(eq(orderLines.orderId, id));
			return {
				...toOrderSummary(row),
				lines: lines.map(({ productId, quantity, unitPriceCents }) => ({
					productId,
					quantity,
					unitPriceCents,
				})),
			};
		},
		/** Persist an order and its lines together; callers wrap this in a unit of work. */
		create: async (
			order: { readonly customerEmail: string; readonly totalCents: number },
			lines: readonly OrderLine[],
		): Promise<Order> => {
			const [row] = await db
				.insert(orders)
				.values({ ...order, createdAt: clock.iso() })
				.returning();
			if (!row) throw new Error("Order insert returned no row");
			await db
				.insert(orderLines)
				.values(lines.map((line) => ({ ...line, orderId: row.id })));
			return { ...toOrderSummary(row), lines };
		},
		withLines: async (id: string): Promise<Order | null> => {
			const row = await db.query.orders.findFirst({
				where: eq(orders.id, id),
				with: { lines: true },
			});
			if (!row) return null;
			return {
				...toOrderSummary(row),
				lines: row.lines.map((line) => ({
					productId: line.productId,
					quantity: line.quantity,
					unitPriceCents: line.unitPriceCents,
				})),
			};
		},
	}),
});
