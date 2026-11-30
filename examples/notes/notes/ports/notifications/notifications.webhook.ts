import type { NoteEvent, Notifier } from "./notifications.port.ts";

/** Production: POST each event as JSON to a webhook. */
export class WebhookNotifier implements Notifier {
	constructor(private readonly url: string) {}

	async notify(event: NoteEvent): Promise<void> {
		const response = await fetch(this.url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(event),
		});
		if (!response.ok) {
			throw new Error(`Webhook responded ${response.status}`);
		}
	}
}
