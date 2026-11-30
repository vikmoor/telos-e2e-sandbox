import { api } from "telos/api";
import type { OrderStatus, OrderSummary } from "~shop/domain/order.ts";
import { listOrdersReader } from "./listOrders.reader.ts";

export const listOrders = api(
	{ mode: "query", expose: true, method: "GET", path: "/orders" },
	async (input: {
		readonly status?: OrderStatus;
	}): Promise<{ readonly orders: OrderSummary[] }> => ({
		orders: await listOrdersReader(input.status),
	}),
);
