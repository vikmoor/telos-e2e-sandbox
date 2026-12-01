import { repository } from "telos/repository";
import { db } from "./notes.database.ts";
import { notes } from "./schema/index.ts";

export type Note = typeof notes.$inferSelect;

export const noteRepository = repository("Notes", {
	database: db,
	table: notes,
	entity: { fromRow: (row): Note => row },
});
