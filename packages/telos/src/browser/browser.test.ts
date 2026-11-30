import { afterEach, describe, expect, it, vi } from "vitest";
import { type ApiContract, ApiError } from "../api/index.ts";
import {
	configureBrowserApi,
	createBrowserClient,
	failureOf,
} from "./index.ts";

const contract: ApiContract = {
	address: "test.search",
	module: "test",
	name: "search",
	mode: "query",
	expose: true,
	method: "GET",
	path: "/search",
	fingerprint: "test",
	request: {
		kind: "object",
		properties: { q: { schema: { kind: "string" }, optional: false } },
	},
	errors: { missing: { status: 404 } },
};
afterEach(() => configureBrowserApi({}));

describe("browser request options", () => {
	it("resolves dynamic headers for each call and overrides them case-insensitively per request", async () => {
		let token = "first";
		const seen: RequestInit[] = [];
		configureBrowserApi({
			baseUrl: "/api",
			headers: async () => ({ authorization: token, "x-default": "yes" }),
			fetch: async (url, init) => {
				expect(url).toBe("/api/search?q=hi");
				seen.push(init);
				return Response.json({ found: true });
			},
		});
		const search = createBrowserClient<
			(input: { q: string }) => Promise<{ found: boolean }>,
			"missing"
		>(contract);
		await search({ q: "hi" });
		token = "second";
		const controller = new AbortController();
		await search(
			{ q: "hi" },
			{ signal: controller.signal, headers: { Authorization: "override" } },
		);
		await search({ q: "hi" });
		expect(
			seen.map((init) => new Headers(init.headers).get("authorization")),
		).toEqual(["first", "override", "second"]);
		expect(new Headers(seen[1]?.headers).get("x-default")).toBe("yes");
		expect(seen[1]?.signal).toBe(controller.signal);
		expect(failureOf(search, new ApiError("missing", "missing"))?.code).toBe(
			"missing",
		);
	});

	it("accepts options as the only argument of no-input endpoints and stops pre-aborted calls", async () => {
		const transport = vi.fn(
			async (_url: string, _init: RequestInit) =>
				new Response(null, { status: 204 }),
		);
		const { request: _request, ...empty } = contract;
		const ping = createBrowserClient<() => Promise<void>>(empty, {
			fetch: transport,
		});
		await ping({ headers: { "x-call": "ping" } });
		expect(
			new Headers(transport.mock.calls[0]?.[1]?.headers).get("x-call"),
		).toBe("ping");
		const controller = new AbortController();
		controller.abort();
		await expect(ping({ signal: controller.signal })).rejects.toMatchObject({
			name: "AbortError",
		});
		expect(transport).toHaveBeenCalledTimes(1);
	});

	it("does not leak per-call headers between concurrent requests", async () => {
		const seen: string[] = [];
		const search = createBrowserClient<(input: { q: string }) => Promise<void>>(
			contract,
			{
				fetch: async (_url, init) => {
					seen.push(new Headers(init.headers).get("x-id") ?? "");
					return new Response(null, { status: 204 });
				},
			},
		);
		await Promise.all([
			search({ q: "a" }, { headers: { "x-id": "a" } }),
			search({ q: "b" }, { headers: { "x-id": "b" } }),
		]);
		expect(seen).toEqual(["a", "b"]);
	});
});
