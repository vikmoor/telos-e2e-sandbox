import { afterEach, describe, expect, it } from "vitest";
import { type ApiContract, ApiError, api } from "../api/index.ts";
import { createExposedApiSurface } from "../internal/http/index.ts";
import {
	createModuleClient,
	registerEndpointLoader,
	resetEndpoints,
} from "../internal/runtime/index.ts";
import { appendResponseHeader, setResponseHeader } from "./index.ts";

const route = {
	address: "test.login",
	module: "test",
	name: "login",
	mode: "command",
	expose: true,
	method: "POST",
	path: "/login",
	fingerprint: "test",
	request: {
		kind: "object",
		properties: { id: { schema: { kind: "string" }, optional: false } },
	},
} as const satisfies ApiContract;
afterEach(resetEndpoints);

describe("typed response headers", () => {
	it("does not leak success cookies when response serialization fails", async () => {
		const handler = api({ mode: "command" }, async () => {
			setResponseHeader("set-cookie", "session=should-not-be-sent");
			return { invalidJson: 1n };
		});
		const { request: _request, ...empty } = route;
		registerEndpointLoader(route.address, async () => handler, empty);
		const response = await createExposedApiSurface([empty]).request("/login", {
			method: "POST",
		});
		expect(response.status).toBe(500);
		expect(response.headers.has("set-cookie")).toBe(false);
	});

	it("preserves typed validation, JSON and client calls, isolating concurrent HTTP requests", async () => {
		const login = api({ mode: "command" }, async (input: { id: string }) => {
			await Promise.resolve();
			setResponseHeader("set-cookie", `session=${input.id}; HttpOnly; Path=/`);
			appendResponseHeader("set-cookie", "preference=dark; Path=/");
			setResponseHeader("x-user", input.id);
			return { userId: input.id };
		});
		registerEndpointLoader(route.address, async () => login, route);
		const app = createExposedApiSurface([route]);
		const responses = await Promise.all(
			["a", "b"].map((id) =>
				app.request("/login", { method: "POST", body: JSON.stringify({ id }) }),
			),
		);
		for (const [index, response] of responses.entries()) {
			const id = index ? "b" : "a";
			expect(response.headers.get("x-user")).toBe(id);
			expect(response.headers.getSetCookie()).toEqual([
				`session=${id}; HttpOnly; Path=/`,
				"preference=dark; Path=/",
			]);
			expect(await response.json()).toEqual({ userId: id });
		}
		const invalid = await app.request("/login", {
			method: "POST",
			body: '{"id":1}',
		});
		expect(invalid.status).toBe(400);
		expect(invalid.headers.has("set-cookie")).toBe(false);
		await expect(
			createModuleClient<typeof login>(route)({ id: "direct" }),
		).resolves.toEqual({ userId: "direct" });
	});

	it("collects nested call headers but discards headers if the outer call fails", async () => {
		const { request: _request, ...empty } = route;
		const nestedRoute = {
			...empty,
			address: "test.nested",
			name: "nested",
			path: "/nested",
		};
		const nested = api({ mode: "command" }, async () => {
			setResponseHeader("x-nested", "yes");
		});
		registerEndpointLoader(
			nestedRoute.address,
			async () => nested,
			nestedRoute,
		);
		const client = createModuleClient<typeof nested>(nestedRoute);
		const parent = api({ mode: "command" }, async (input: { id: string }) => {
			await client();
			if (input.id === "fail") throw ApiError.badRequest();
		});
		registerEndpointLoader(route.address, async () => parent, route);
		const app = createExposedApiSurface([route]);
		const success = await app.request("/login", {
			method: "POST",
			body: '{"id":"ok"}',
		});
		expect(success.status).toBe(204);
		expect(success.headers.get("x-nested")).toBe("yes");
		const failure = await app.request("/login", {
			method: "POST",
			body: '{"id":"fail"}',
		});
		expect(failure.status).toBe(400);
		expect(failure.headers.has("x-nested")).toBe(false);
	});
});
