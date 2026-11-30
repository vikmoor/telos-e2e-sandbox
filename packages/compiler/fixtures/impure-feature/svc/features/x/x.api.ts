import { sql } from "drizzle-orm";
import { api } from "telos/api";

export const x = api(
	{ mode: "query" },
	async (): Promise<{ readonly q: string }> => ({ q: String(sql`1`) }),
);
