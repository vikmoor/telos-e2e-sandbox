import type { Notifier, ShopEvent } from "./notifications.port.ts";

export class RecordingNotifier implements Notifier {
	readonly events: ShopEvent[] = [];

	async notify(event: ShopEvent): Promise<void> {
		this.events.push(event);
	}
}
