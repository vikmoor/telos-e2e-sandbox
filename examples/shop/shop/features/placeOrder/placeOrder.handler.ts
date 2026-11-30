import type { InferOutput } from "telos/api";
import { fail, ok } from "telos/support";
import { orderRepository } from "~shop/database/repositories/orders.repository.ts";
import { productRepository } from "~shop/database/repositories/products.repository.ts";
import { db } from "~shop/database/shop.database.ts";
import {
	type Order,
	type OrderLine,
	orderTotal,
	validateLines,
} from "~shop/domain/order.ts";
import { validateQuantity } from "~shop/domain/product.ts";
import { shop } from "~telos/clients";
import type { placeOrderInput } from "./placeOrder.schema.ts";

/**
 * Reserve stock for every line and record the order in one unit of work.
 * Any failure outcome rolls back every decrement made so far.
 */
export const handlePlaceOrder = async (
	input: InferOutput<typeof placeOrderInput>,
) =>
	db.unitOfWork(
		{
			idempotency: {
				operation: "shop.placeOrder",
				key: input.checkoutId,
				input: { customerEmail: input.customerEmail, lines: input.lines },
			},
		},
		async () => {
			const requested = validateLines(input.lines);
			if (!requested.ok) return requested;
			const lines: OrderLine[] = [];
			for (const line of requested.value) {
				const quantity = validateQuantity(line.quantity);
				if (!quantity.ok) return quantity;
				const adjusted = await productRepository.adjustStock(
					line.productId,
					-quantity.value,
				);
				if (!adjusted.ok)
					return fail(
						"insufficientStock",
						`Not enough stock for ${line.productId}`,
					);
				if (!adjusted.value)
					return fail("unknownProduct", `No product ${line.productId}`);
				lines.push({
					productId: line.productId,
					quantity: quantity.value,
					unitPriceCents: adjusted.value.priceCents,
				});
			}
			const order = await orderRepository.create(
				{ customerEmail: input.customerEmail, totalCents: orderTotal(lines) },
				lines,
			);
			// Commits with the order; a crash after this point cannot lose it.
			await shop.announceOrder.enqueue({
				event: {
					kind: "orderPlaced",
					orderId: order.id,
					totalCents: order.totalCents,
				},
			});
			return ok<Order>(order);
		},
	);
