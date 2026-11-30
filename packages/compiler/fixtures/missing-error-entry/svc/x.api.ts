import { api, fail, ok } from "telos/api";

export const x = api(
	{ mode: "query", errors: { a: 404 } },
	async (input: { id: string }) =>
		input.id === "a"
			? fail("a")
			: input.id === "b"
				? fail("b")
				: ok({ id: input.id }),
);
