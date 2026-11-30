import { eq } from "drizzle-orm";
import { clock } from "telos/clock";
import { repository } from "telos/repository";
import { db } from "~notes/database/notes.database.ts";
import { notes } from "~notes/database/schema/index.ts";
import type { Note } from "~notes/domain/note.ts";

export const toNote = (row: typeof notes.$inferSelect): Note => ({
	id: row.id,
	title: row.title,
	body: row.body,
	createdAt: row.createdAt,
	updatedAt: row.updatedAt,
});

/** The repository stamps timestamps from the application clock, so tests control them. */
export const noteRepository = repository("Notes", {
	database: db,
	table: notes,
	entity: { fromRow: toNote },
	methods: () => ({
		create: async (draft: {
			readonly title: string;
			readonly body: string;
		}): Promise<Note> => {
			const now = clock.iso();
			const [row] = await db
				.insert(notes)
				.values({ ...draft, createdAt: now, updatedAt: now })
				.returning();
			if (!row) throw new Error("Note insert returned no row");
			return toNote(row);
		},
		edit: async (
			id: string,
			patch: { readonly title?: string; readonly body?: string },
		): Promise<Note | null> => {
			const [row] = await db
				.update(notes)
				.set({ ...patch, updatedAt: clock.iso() })
				.where(eq(notes.id, id))
				.returning();
			return row ? toNote(row) : null;
		},
	}),
});
