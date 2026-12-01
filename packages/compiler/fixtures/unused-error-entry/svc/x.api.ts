import { fail, ok, query } from "telos/api";

export const x = query(
	{ errors: { a: 404, b: 409 } },
	async (input: { id: string }) =>
		input.id === "a" ? fail("a") : ok({ id: input.id }),
);
