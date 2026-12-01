import { command, fail, ok } from "telos/api";
import { clock } from "telos/clock";
import { noteRepository } from "~notes/database/notes.repository.ts";

export const create = command(
	{
		http: { method: "POST", path: "/notes" },
		errors: { titleRequired: 422 },
	},
	async (input: { title: string; body?: string }) => {
		const title = input.title.trim();
		if (!title) return fail("titleRequired", "Enter a title for your note.");
		const now = clock.iso();
		return ok(
			await noteRepository.insert({
				title,
				body: input.body?.trim() ?? "",
				createdAt: now,
				updatedAt: now,
			}),
		);
	},
);
