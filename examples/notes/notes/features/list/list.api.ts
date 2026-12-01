import { query } from "telos/api";
import type { Note } from "~notes/domain/note.ts";
import { listNotesReader } from "./list.reader.ts";

export const list = query(
	{ http: { method: "GET", path: "/notes" } },
	async (input: {
		readonly limit?: number;
	}): Promise<{ readonly notes: Note[] }> => ({
		notes: await listNotesReader(input.limit),
	}),
);
