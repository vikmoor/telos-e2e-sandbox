import { fail, ok, query } from "telos/api";
import { noteRepository } from "~notes/database/repositories/notes.repository.ts";

export const get = query(
	{
		http: { method: "GET", path: "/notes/:id" },
		errors: { noteNotFound: 404 },
	},
	async (input: { readonly id: string }) => {
		const note = await noteRepository.find(input.id);
		return note ? ok(note) : fail("noteNotFound", `Note ${input.id} not found`);
	},
);
