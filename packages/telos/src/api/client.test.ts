import { describe, expect, expectTypeOf, it } from "vitest";
import { createBrowserClient } from "../browser/index.ts";
import { createModuleClient } from "../internal/runtime/index.ts";
import {
	type ApiEndpoint,
	ApiError,
	api,
	type FailureOf,
	fail,
	failureOf,
	type InputOf,
	type OutputOf,
	ok,
	type,
	unimplemented,
} from "./index.ts";

const get = api(
	{ mode: "query", errors: { missing: 404 } },
	async (input: { id: string }) =>
		input.id ? ok({ id: input.id }) : fail("missing"),
);
const contract = {
	address: "test.get",
	module: "test",
	name: "get",
	mode: "query",
	expose: true,
	method: "GET",
	path: "/items/:id",
	fingerprint: "test",
	errors: { missing: { status: 404 } },
} as const;

describe("client contracts", () => {
	it("narrows declared and framework failures, rejecting unrelated errors", async () => {
		const error: unknown = await get({ id: "" }).catch(
			(error: unknown) => error,
		);
		expect(failureOf(get, error)?.code).toBe("missing");
		expect(failureOf(get, new ApiError("bad_request", "bad"))?.code).toBe(
			"bad_request",
		);
		expect(failureOf(get, new ApiError("other", "other"))).toBeUndefined();
		expect(failureOf(get, new ApiError("toString", "other"))).toBeUndefined();
		expect(failureOf(get, new Error("missing"))).toBeUndefined();
		for (const client of [
			createModuleClient<typeof get>(contract),
			createBrowserClient<typeof get>(contract),
		]) {
			expect(failureOf(client, error)?.code).toBe("missing");
		}
	});

	it("preserves contract types across signatures, wrappers and enqueue-only clients", () => {
		expectTypeOf<InputOf<typeof get>>().toEqualTypeOf<{ id: string }>();
		expectTypeOf<OutputOf<typeof get>>().toEqualTypeOf<{ id: string }>();
		expectTypeOf<FailureOf<typeof get>>().toEqualTypeOf<"missing">();
		const wrapped = <I, O, K extends string>(endpoint: ApiEndpoint<I, O, K>) =>
			endpoint;
		expectTypeOf<
			FailureOf<
				ReturnType<typeof wrapped<{ id: string }, { id: string }, "missing">>
			>
		>().toEqualTypeOf<"missing">();
		const annotated: ApiEndpoint<{ id: string }, { id: string }> = get;
		expectTypeOf<OutputOf<typeof annotated>>().toEqualTypeOf<{ id: string }>();
		const queued = createModuleClient<typeof get, "required">(contract);
		expectTypeOf<InputOf<typeof queued>>().toEqualTypeOf<{ id: string }>();
		expectTypeOf<OutputOf<typeof queued>>().toEqualTypeOf<{ id: string }>();
		expectTypeOf<FailureOf<typeof queued>>().toEqualTypeOf<"missing">();
		const noInput = api({ mode: "query" }, async () => 3);
		// @ts-expect-error capturing error keys must still reject unknown options
		api({ mode: "query", expsoe: true }, async () => 1);
		const explicit = api<{ id: string }, { id: string }>(
			{ mode: "query" },
			async (input) => input,
		);
		expectTypeOf<InputOf<typeof explicit>>().toEqualTypeOf<{ id: string }>();
		const unused = api({ mode: "query", errors: { declared: 404 } }, async () =>
			ok(),
		);
		expectTypeOf<FailureOf<typeof unused>>().toEqualTypeOf<"declared">();
		expectTypeOf<InputOf<typeof noInput>>().toEqualTypeOf<void>();
		expectTypeOf<FailureOf<typeof noInput>>().toEqualTypeOf<never>();
		const schema = {
			"~standard": {
				version: 1 as const,
				vendor: "test",
				validate: (input: unknown) => ({ value: { count: Number(input) } }),
				types: undefined as
					| { input: { count: string }; output: { count: number } }
					| undefined,
			},
		};
		const refined = api(
			{ mode: "query", input: schema },
			async (input) => input.count,
		);
		expectTypeOf<InputOf<typeof refined>>().toEqualTypeOf<{ count: string }>();
		expectTypeOf<OutputOf<typeof refined>>().toEqualTypeOf<number>();
		const raw = api(
			{ mode: "raw", expose: true, method: "GET", path: "/raw" },
			async (_request: Request) => new Response(),
		);
		expectTypeOf<OutputOf<typeof raw>>().toEqualTypeOf<Response>();
		const failure = failureOf(get, new ApiError("missing", "missing"));
		if (failure) {
			// @ts-expect-error undeclared failure name
			failure.code === "misspelled";
			expectTypeOf(failure.details).toEqualTypeOf<unknown>();
		}
		const stub = api(
			{
				mode: "command",
				input: type<{ orderId: string }>(),
				output: type<{ totalCents: number }>(),
				errors: ["emptyOrder", "insufficientStock"],
			},
			unimplemented(),
		);
		expectTypeOf<InputOf<typeof stub>>().toEqualTypeOf<{ orderId: string }>();
		expectTypeOf<OutputOf<typeof stub>>().toEqualTypeOf<{
			totalCents: number;
		}>();
		expectTypeOf<FailureOf<typeof stub>>().toEqualTypeOf<
			"emptyOrder" | "insufficientStock"
		>();
		const noInputStub = api(
			{ mode: "query", input: type<void>(), output: type<number>() },
			unimplemented(),
		);
		expectTypeOf<InputOf<typeof noInputStub>>().toEqualTypeOf<void>();
		expectTypeOf<OutputOf<typeof noInputStub>>().toEqualTypeOf<number>();
	});
});
