import { api } from "telos/api";
import {
	notifications,
	type ShopEvent,
} from "~shop/ports/notifications/notifications.port.ts";

/**
 * Tell the outside world about an order. Handlers enqueue this inside their
 * unit of work, so the announcement commits with the order and survives a
 * crash. Delivery is at least once: receivers dedupe on the order and kind.
 */
export const announceOrder = api(
	{ mode: "command", background: { mode: "required", maxAttempts: 8 } },
	async (input: { readonly event: ShopEvent }) => {
		await notifications.notify(input.event);
	},
);
