import { api, fail, ok } from "telos/api";

export const x = api(
	{ mode: "query", errors: { a: 404, b: 409 } },
	async (input: { id: string }) =>
		input.id === "a" ? fail("a") : ok({ id: input.id }),
);
