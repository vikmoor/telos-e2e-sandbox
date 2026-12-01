import { query } from "telos/api";
import { listNotes } from "./list.reader.ts";

export const list = query(
	{ http: { method: "GET", path: "/notes" } },
	async () => ({ notes: await listNotes() }),
);
