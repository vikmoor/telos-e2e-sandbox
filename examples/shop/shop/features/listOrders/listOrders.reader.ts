import { desc, eq } from "drizzle-orm";
import { reader } from "telos/reader";
import { toOrderSummary } from "~shop/database/repositories/orders.repository.ts";
import { orders } from "~shop/database/schema/index.ts";
import { db } from "~shop/database/shop.database.ts";
import type { OrderStatus, OrderSummary } from "~shop/domain/order.ts";

export const listOrdersReader = reader(
	"ListOrders",
	{ database: db },
	(r) =>
		async (status?: OrderStatus): Promise<OrderSummary[]> =>
			r.rows(
				r.db
					.select()
					.from(orders)
					.where(status ? eq(orders.status, status) : undefined)
					.orderBy(desc(orders.createdAt)),
				toOrderSummary,
			),
);
