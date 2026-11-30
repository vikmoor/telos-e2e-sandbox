import { api } from "telos/api";
import { handleRestock } from "./restock.handler.ts";
import { restockInput } from "./restock.schema.ts";

export const restock = api(
	{
		mode: "command",
		input: restockInput,
		background: { maxAttempts: 5 },
		expose: true,
		method: "POST",
		path: "/products/:id/restock",
		errors: {
			idempotencyConflict: 409,
			productNotFound: 404,
			invalidQuantity: 422,
		},
	},
	handleRestock,
);
