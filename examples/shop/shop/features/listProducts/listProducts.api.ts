import { api } from "telos/api";
import type { Product } from "~shop/domain/product.ts";
import { listProductsReader } from "./listProducts.reader.ts";

export const listProducts = api(
	{ mode: "query", expose: true, method: "GET", path: "/products" },
	async (): Promise<{ readonly products: Product[] }> => ({
		products: await listProductsReader(),
	}),
);
