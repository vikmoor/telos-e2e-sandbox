import { query } from "telos/api";
import { things } from "~svc/database/schema/index.ts";

export const x = query(
	{},
	async (): Promise<{ readonly q: string }> => ({ q: things.name.name }),
);
