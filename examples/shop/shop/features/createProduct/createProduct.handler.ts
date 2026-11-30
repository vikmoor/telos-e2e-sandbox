import type { InferOutput } from "telos/api";
import { fail, ok } from "telos/support";
import { productRepository } from "~shop/database/repositories/products.repository.ts";
import { type Product, validatePrice } from "~shop/domain/product.ts";
import type { createProductInput } from "./createProduct.schema.ts";

export const handleCreateProduct = async (
	input: InferOutput<typeof createProductInput>,
) => {
	const price = validatePrice(input.priceCents);
	if (!price.ok) return price;
	const inserted = await productRepository.insert({
		sku: input.sku,
		name: input.name,
		priceCents: price.value,
		stock: input.stock ?? 0,
	});
	if (!inserted.ok) return fail("skuTaken", `SKU ${input.sku} already exists`);
	return ok<Product>(inserted.value);
};
