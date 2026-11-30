import { api } from "telos/api";
import { shop } from "~telos/clients";

/** Aggregates over the shop module through its generated client, without changing either module's data. */
export const salesSummary = api(
	{ mode: "query", expose: true, method: "GET", path: "/reports/sales" },
	async (): Promise<{
		readonly placedOrders: number;
		readonly cancelledOrders: number;
		readonly revenueCents: number;
	}> => {
		const { orders } = await shop.listOrders({});
		const placed = orders.filter((order) => order.status === "placed");
		const summary = {
			placedOrders: placed.length,
			cancelledOrders: orders.length - placed.length,
			revenueCents: placed.reduce((sum, order) => sum + order.totalCents, 0),
		};
		return summary;
	},
);
