import { desc } from "drizzle-orm";
import { reader } from "telos/reader";
import { db } from "~notes/database/notes.database.ts";
import { toNote } from "~notes/database/repositories/notes.repository.ts";
import { notes } from "~notes/database/schema/index.ts";
import type { Note } from "~notes/domain/note.ts";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export const listNotesReader = reader(
	"ListNotes",
	{ database: db },
	(r) =>
		async (limit?: number): Promise<Note[]> => {
			const capped = Math.min(Math.max(limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
			return r.rows(
				r.db.select().from(notes).orderBy(desc(notes.createdAt)).limit(capped),
				toNote,
			);
		},
);
