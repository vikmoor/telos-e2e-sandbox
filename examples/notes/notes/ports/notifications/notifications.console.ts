import type { NoteEvent, Notifier } from "./notifications.port.ts";

/** Local development: print instead of calling anything. */
export class ConsoleNotifier implements Notifier {
	async notify(event: NoteEvent): Promise<void> {
		console.log(
			`[notifications] ${event.kind}: "${event.title}" (${event.noteId})`,
		);
	}
}
