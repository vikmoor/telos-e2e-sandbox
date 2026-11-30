import type { NoteEvent, Notifier } from "./notifications.port.ts";

/** Tests: remember every event so assertions can inspect them. */
export class RecordingNotifier implements Notifier {
	readonly events: NoteEvent[] = [];

	async notify(event: NoteEvent): Promise<void> {
		this.events.push(event);
	}
}
