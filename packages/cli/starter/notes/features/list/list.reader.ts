import { desc } from "drizzle-orm";
import { reader } from "telos/reader";
import { db } from "~notes/database/notes.database.ts";
import type { Note } from "~notes/database/notes.repository.ts";
import { notes } from "~notes/database/schema/index.ts";

export const listNotes = reader(
	"ListNotes",
	db,
	async (r): Promise<Note[]> =>
		r.db
			.select()
			.from(notes)
			.orderBy(desc(notes.createdAt), desc(notes.id))
			.limit(50),
);
