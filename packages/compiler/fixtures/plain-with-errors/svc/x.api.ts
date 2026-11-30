import { api } from "telos/api";

export const x = api(
	{ mode: "query", errors: { a: 404 } },
	async (input: { id: string }) => ({ id: input.id }),
);
