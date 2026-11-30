import { port } from "telos/port";
import { webhookUrl } from "./notifications.secrets.ts";

export type ShopEvent =
	| {
			readonly kind: "orderPlaced";
			readonly orderId: string;
			readonly totalCents: number;
	  }
	| { readonly kind: "orderCancelled"; readonly orderId: string };

export interface Notifier {
	notify(event: ShopEvent): Promise<void>;
}

export const notifications = port<Notifier>("Notifications", {
	default: async () => {
		return new (await import("./notifications.webhook.ts")).WebhookNotifier(
			webhookUrl(),
		);
	},
	local: async () =>
		new (await import("./notifications.console.ts")).ConsoleNotifier(),
	test: async () =>
		new (await import("./notifications.recording.ts")).RecordingNotifier(),
});
