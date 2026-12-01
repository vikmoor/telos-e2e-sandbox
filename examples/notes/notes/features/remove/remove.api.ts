import { command, fail, ok } from "telos/api";
import { noteRepository } from "~notes/database/repositories/notes.repository.ts";

export const remove = command(
	{
		http: { method: "DELETE", path: "/notes/:id" },
		errors: { noteNotFound: 404 },
	},
	async (input: { readonly id: string }) =>
		(await noteRepository.delete(input.id))
			? ok()
			: fail("noteNotFound", `Note ${input.id} not found`),
);
