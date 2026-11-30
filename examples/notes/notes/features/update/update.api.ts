import { api, fail, ok } from "telos/api";
import { noteRepository } from "~notes/database/repositories/notes.repository.ts";
import { validateTitle } from "~notes/domain/note.ts";

export const update = api(
	{
		mode: "command",
		expose: true,
		method: "PATCH",
		path: "/notes/:id",
		errors: { noteNotFound: 404, titleRequired: 422 },
	},
	async (input: {
		readonly id: string;
		readonly title?: string;
		readonly body?: string;
	}) => {
		const title =
			input.title === undefined ? undefined : validateTitle(input.title);
		if (title && !title.ok) return title;
		const note = await noteRepository.edit(input.id, {
			...(title ? { title: title.value } : {}),
			...(input.body === undefined ? {} : { body: input.body }),
		});
		return note ? ok(note) : fail("noteNotFound", `Note ${input.id} not found`);
	},
);
