import { api, fail, ok } from "telos/api";
import * as z from "zod";
import { orderRepository } from "~shop/database/repositories/orders.repository.ts";
import type { Order } from "~shop/domain/order.ts";

export const getOrder = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/orders/:id",
		errors: { orderNotFound: 404 },
		input: z.object({ id: z.uuid() }),
	},
	async (input: { readonly id: string }) => {
		const order = await orderRepository.withLines(input.id);
		return order ? ok<Order>(order) : fail("orderNotFound");
	},
);
