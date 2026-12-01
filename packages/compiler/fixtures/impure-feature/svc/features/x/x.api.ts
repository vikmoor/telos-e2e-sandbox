import { sql } from "drizzle-orm";
import { query } from "telos/api";

export const x = query(
	{},
	async (): Promise<{ readonly q: string }> => ({ q: String(sql`1`) }),
);
