import { api } from "telos/api";
import { things } from "~svc/database/schema/index.ts";

export const x = api(
	{ mode: "query" },
	async (): Promise<{ readonly q: string }> => ({ q: things.name.name }),
);
