import { describe, expect, it } from "vitest";
import {
	API_META,
	ApiError,
	api,
	currentIdempotency,
	fail,
	isTypeContract,
	isUnimplemented,
	ok,
	type,
	unimplemented,
} from "./index.ts";

describe("api() with outcomes", () => {
	const get = api(
		{
			mode: "query",
			errors: { noteNotFound: 404, stale: { status: 409, message: "Stale" } },
		},
		async (input: { id: string }) => {
			if (input.id === "missing")
				return fail("noteNotFound", `Note ${input.id} not found`);
			if (input.id === "stale") return fail("stale");
			if (input.id === "typo") return fail("nope" as "stale");
			return ok({ id: input.id });
		},
	);

	it("unwraps ok values for callers", async () => {
		await expect(get({ id: "a" })).resolves.toEqual({ id: "a" });
	});

	it("turns fail() into an ApiError with the kind as code and the declared status", async () => {
		const error = await get({ id: "missing" }).catch(
			(caught: unknown) => caught,
		);
		expect(error).toBeInstanceOf(ApiError);
		expect(error).toMatchObject({
			code: "noteNotFound",
			status: 404,
			message: "Note missing not found",
		});
	});

	it("uses the declared default message, then a humanized kind", async () => {
		await expect(get({ id: "stale" })).rejects.toMatchObject({
			code: "stale",
			status: 409,
			message: "Stale",
		});
		const bare = api(
			{ mode: "query", errors: { quotaExceeded: 429 } },
			async () => fail("quotaExceeded"),
		);
		await expect(bare()).rejects.toMatchObject({
			status: 429,
			message: "Quota exceeded",
		});
	});

	it("refuses undeclared kinds at runtime", async () => {
		await expect(get({ id: "typo" })).rejects.toThrow(
			/undeclared failure kind "nope"/u,
		);
	});

	it("passes plain return values through untouched", async () => {
		const plain = api({ mode: "query" }, async () => ({ ok: "yes" }));
		await expect(plain()).resolves.toEqual({ ok: "yes" });
		const empty = api({ mode: "command", errors: { x: 400 } }, async () =>
			ok(),
		);
		await expect(empty()).resolves.toBeUndefined();
	});

	it("validates the errors table at declaration time", () => {
		expect(() =>
			api({ mode: "query", errors: { "not an id": 404 } }, async () => ok()),
		).toThrow(/identifier/u);
		expect(() =>
			api({ mode: "query", errors: { fine: 200 } }, async () => ok()),
		).toThrow(/4xx or 5xx/u);
		expect(get[API_META].errors).toEqual({
			noteNotFound: { status: 404 },
			stale: { status: 409, message: "Stale" },
		});
	});
});

describe("api() with a Standard Schema input", () => {
	const emailSchema = {
		"~standard": {
			version: 1 as const,
			vendor: "test",
			validate: (value: unknown) => {
				const email = (value as { email?: unknown }).email;
				return typeof email === "string" && email.includes("@")
					? { value: { email: email.trim().toLowerCase() } }
					: { issues: [{ message: "must be an email", path: ["email"] }] };
			},
			types: undefined as
				| { input: { email: string }; output: { email: string } }
				| undefined,
		},
	};
	const subscribe = api(
		{ mode: "command", input: emailSchema },
		async (input) => ({ stored: input.email }),
	);

	it("validates and hands the schema's output to the handler", async () => {
		await expect(subscribe({ email: "  A@Example.com " })).resolves.toEqual({
			stored: "a@example.com",
		});
	});

	it("rejects with bad_request and issue paths", async () => {
		await expect(subscribe({ email: "nope" })).rejects.toMatchObject({
			code: "bad_request",
			status: 400,
			details: [{ path: "$.email", message: "must be an email" }],
		});
	});
});

describe("design-first api() primitives", () => {
	it("supports type<T>() as a passthrough input/output contract and unimplemented() stubs", async () => {
		const inputContract = type<{ id: string }>();
		const outputContract = type<{ id: string; ok: boolean }>();
		expect(isTypeContract(inputContract)).toBe(true);
		const stub = unimplemented("checkout pending");
		expect(isUnimplemented(stub)).toBe(true);

		const endpoint = api(
			{
				mode: "command",
				input: inputContract,
				output: outputContract,
				errors: ["emptyOrder", "insufficientStock"],
			},
			stub,
		);
		expect(endpoint[API_META].errors).toEqual({
			emptyOrder: { status: 422 },
			insufficientStock: { status: 422 },
		});
		await expect(endpoint({ id: "1" })).rejects.toMatchObject({
			code: "unimplemented",
			status: 501,
		});
	});

	it("rejects array-form errors on exposed endpoints and duplicate error kinds", () => {
		expect(() =>
			api(
				{
					mode: "command",
					expose: true,
					method: "POST",
					path: "/x",
					errors: ["badInput"],
				},
				async () => fail("badInput"),
			),
		).toThrow(/HTTP status/u);
		expect(() =>
			api({ mode: "command", errors: ["dup", "dup"] }, async () => fail("dup")),
		).toThrow(/Duplicate error kind/u);
	});

	it("projects exposed HTTP responses to strip undeclared extra columns", async () => {
		const { createExposedApiSurface } = await import(
			"../internal/http/index.ts"
		);
		const { registerEndpointLoader, resetEndpoints } = await import(
			"../internal/runtime/index.ts"
		);
		resetEndpoints();
		const endpoint = api(
			{
				mode: "query",
				expose: true,
				method: "GET",
				path: "/users/:id",
				input: type<{ id: string }>(),
				output: type<{ id: string; name: string }>(),
			},
			async (input) =>
				({
					id: input.id,
					name: "Ada",
					passwordHash: "secret-hash",
				}) as { id: string; name: string },
		);
		const route = {
			address: "users.get",
			module: "users",
			name: "get",
			mode: "query" as const,
			expose: true as const,
			method: "GET" as const,
			path: "/users/:id",
			request: {
				kind: "object" as const,
				properties: {
					id: { schema: { kind: "string" as const }, optional: false },
				},
			},
			response: {
				kind: "object" as const,
				properties: {
					id: { schema: { kind: "string" as const }, optional: false },
					name: { schema: { kind: "string" as const }, optional: false },
				},
			},
			fingerprint: "fp",
		};
		registerEndpointLoader(route.address, async () => endpoint, route);
		const http = createExposedApiSurface([route]);
		const res = await http.request("/users/u1");
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ id: "u1", name: "Ada" });
		resetEndpoints();
	});

	it("provides db.unitOfWork idempotency options via currentIdempotency() without duplicating operation names", async () => {
		const place = api(
			{
				mode: "command",
				idempotency: { key: "checkoutId", operation: "shop.placeOrder" },
				input: type<{ checkoutId: string; amount: number }>(),
				output: type<{
					readonly idempotency: {
						readonly operation: string;
						readonly key: string;
						readonly input: unknown;
					};
				}>(),
				errors: ["idempotencyConflict"],
			},
			async () => ok(currentIdempotency()),
		);
		await expect(place({ checkoutId: "chk-1", amount: 500 })).resolves.toEqual({
			idempotency: {
				operation: "shop.placeOrder",
				key: "chk-1",
				input: { amount: 500 },
			},
		});
		expect(() =>
			api({ mode: "query", idempotency: { key: "id" } }, async () => 1),
		).toThrow(/command endpoints/u);
	});
});
