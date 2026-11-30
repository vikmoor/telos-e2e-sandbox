import type { Notifier, ShopEvent } from "./notifications.port.ts";

export class WebhookNotifier implements Notifier {
	constructor(private readonly url: string) {}

	async notify(event: ShopEvent): Promise<void> {
		const response = await fetch(this.url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(event),
		});
		if (!response.ok) throw new Error(`Webhook responded ${response.status}`);
	}
}
