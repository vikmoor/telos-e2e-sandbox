import { fail, ok } from "telos/support";
import { orderRepository } from "~shop/database/repositories/orders.repository.ts";
import { productRepository } from "~shop/database/repositories/products.repository.ts";
import { db } from "~shop/database/shop.database.ts";
import type { Order } from "~shop/domain/order.ts";
import { shop } from "~telos/clients";

/** Return every line's stock and mark the order cancelled, atomically. */
export const handleCancelOrder = async (input: { readonly id: string }) =>
	db.unitOfWork(async () => {
		const order = await orderRepository.cancelIfPlaced(input.id);
		if (!order)
			return (await orderRepository.find(input.id))
				? fail("alreadyCancelled")
				: fail("orderNotFound");
		for (const line of order.lines) {
			const restored = await productRepository.adjustStock(
				line.productId,
				line.quantity,
			);
			if (!restored.ok || !restored.value)
				throw new Error(`Could not restore stock for ${line.productId}`);
		}
		await shop.announceOrder.enqueue({
			event: { kind: "orderCancelled", orderId: order.id },
		});
		return ok<Order>(order);
	});
