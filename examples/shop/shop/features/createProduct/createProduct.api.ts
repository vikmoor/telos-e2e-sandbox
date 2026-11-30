import { api } from "telos/api";
import { handleCreateProduct } from "./createProduct.handler.ts";
import { createProductInput } from "./createProduct.schema.ts";

export const createProduct = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/products",
		errors: { skuTaken: 409, invalidPrice: 422 },
		input: createProductInput,
	},
	handleCreateProduct,
);
