import { api } from "telos/api";
import { handlePlaceOrder } from "./placeOrder.handler.ts";
import { placeOrderInput } from "./placeOrder.schema.ts";

export const placeOrder = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/orders",
		errors: {
			idempotencyConflict: 409,
			emptyOrder: 422,
			invalidQuantity: 422,
			unknownProduct: 404,
			insufficientStock: 409,
		},
		input: placeOrderInput,
	},
	handlePlaceOrder,
);
