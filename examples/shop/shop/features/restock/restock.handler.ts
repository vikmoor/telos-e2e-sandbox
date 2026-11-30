import type { InferOutput } from "telos/api";
import { fail, ok } from "telos/support";
import { productRepository } from "~shop/database/repositories/products.repository.ts";
import { db } from "~shop/database/shop.database.ts";
import { type Product, validateQuantity } from "~shop/domain/product.ts";
import type { restockInput } from "./restock.schema.ts";

export const handleRestock = async (input: InferOutput<typeof restockInput>) =>
	db.unitOfWork(
		{
			idempotency: {
				operation: "shop.restock",
				key: input.adjustmentId,
				input: { id: input.id, quantity: input.quantity },
			},
		},
		async () => {
			const quantity = validateQuantity(input.quantity);
			if (!quantity.ok) return quantity;
			const adjusted = await productRepository.adjustStock(
				input.id,
				quantity.value,
			);
			if (!adjusted.ok)
				throw new Error(`Unexpected ${adjusted.kind} while restocking`);
			if (!adjusted.value) return fail("productNotFound");
			return ok<Product>(adjusted.value);
		},
	);
