import { port } from "telos/port";
import { webhookUrl } from "./notifications.secrets.ts";

/** What the notes module needs from a notification channel. */
export interface NoteEvent {
	readonly kind: "noteCreated";
	readonly noteId: string;
	readonly title: string;
}

export interface Notifier {
	notify(event: NoteEvent): Promise<void>;
}

/**
 * The notification channel, declared once. Adapters live in sibling files
 * named by implementation (`notifications.webhook.ts`), each loaded only by
 * the mode that uses it. Tests may pass their own instance through
 * `createTestApp({ overrides: [provide(notifications, recorder)] })`.
 */
export const notifications = port<Notifier>("Notifications", {
	default: async () => {
		const { WebhookNotifier } = await import("./notifications.webhook.ts");
		return new WebhookNotifier(webhookUrl());
	},
	local: async () =>
		new (await import("./notifications.console.ts")).ConsoleNotifier(),
	test: async () =>
		new (await import("./notifications.recording.ts")).RecordingNotifier(),
});
