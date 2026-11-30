import { api, ok } from "telos/api";
import { afterCommit } from "telos/database";
import { db } from "~notes/database/notes.database.ts";
import { noteRepository } from "~notes/database/repositories/notes.repository.ts";
import { validateTitle } from "~notes/domain/note.ts";
import { notifications } from "~notes/ports/notifications/notifications.port.ts";

export const create = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/notes",
		errors: { titleRequired: 422 },
	},
	async (input: { readonly title: string; readonly body?: string }) =>
		db.unitOfWork(async () => {
			const title = validateTitle(input.title);
			if (!title.ok) return title;
			const note = await noteRepository.create({
				title: title.value,
				body: input.body ?? "",
			});
			await afterCommit(() =>
				notifications.notify({
					kind: "noteCreated",
					noteId: note.id,
					title: note.title,
				}),
			);
			return ok(note);
		}),
);
