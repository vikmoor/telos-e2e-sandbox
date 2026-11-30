import { api } from "telos/api";
import * as z from "zod";
import { handleCancelOrder } from "./cancelOrder.handler.ts";

export const cancelOrder = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/orders/:id/cancel",
		errors: { orderNotFound: 404, alreadyCancelled: 409 },
		input: z.object({ id: z.uuid() }),
	},
	handleCancelOrder,
);
