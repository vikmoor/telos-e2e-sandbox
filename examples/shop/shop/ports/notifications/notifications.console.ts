import type { Notifier, ShopEvent } from "./notifications.port.ts";

export class ConsoleNotifier implements Notifier {
	async notify(event: ShopEvent): Promise<void> {
		console.log(`[notifications] ${JSON.stringify(event)}`);
	}
}
