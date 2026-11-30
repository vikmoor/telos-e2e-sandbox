import { api, fail, ok } from "telos/api";
import { noteRepository } from "~notes/database/repositories/notes.repository.ts";

export const remove = api(
	{
		mode: "command",
		expose: true,
		method: "DELETE",
		path: "/notes/:id",
		errors: { noteNotFound: 404 },
	},
	async (input: { readonly id: string }) =>
		(await noteRepository.delete(input.id))
			? ok()
			: fail("noteNotFound", `Note ${input.id} not found`),
);
