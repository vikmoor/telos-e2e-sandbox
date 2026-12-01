import { query } from "telos/api";

export const x = query(
	{ errors: { a: 404 } },
	async (input: { id: string }) => ({ id: input.id }),
);
