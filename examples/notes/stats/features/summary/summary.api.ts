import { query } from "telos/api";
import { notes } from "~telos/clients";

/** Calls the notes module through its generated client. */
export const summary = query(
	{ http: { method: "GET", path: "/stats" } },
	async (): Promise<{
		readonly count: number;
		readonly latestTitle: string | null;
	}> => {
		const result = await notes.list({ limit: 200 });
		return {
			count: result.notes.length,
			latestTitle: result.notes[0]?.title ?? null,
		};
	},
);
