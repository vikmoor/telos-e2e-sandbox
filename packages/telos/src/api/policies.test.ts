import { afterEach, expect, it, vi } from "vitest";
import { cache, cacheResourceKey } from "../cache/index.ts";
import { coordinationResourceKey, rateLimit } from "../coordination/index.ts";
import { localCache } from "../internal/data/cache.ts";
import { createExposedApiSurface } from "../internal/http/index.ts";
import {
	bindResource,
	createModuleClient,
	registerEndpointLoader,
	resetEndpoints,
	resetResources,
} from "../internal/runtime/index.ts";
import {
	type ApiContract,
	ApiError,
	command,
	failureOf,
	query,
} from "./index.ts";

afterEach(() => {
	resetEndpoints();
	resetResources();
});

const route = {
	address: "items.read",
	module: "items",
	name: "read",
	mode: "query",
	expose: true,
	method: "GET",
	path: "/items",
	fingerprint: "v1",
	response: { kind: "number" },
} as const satisfies ApiContract;

it("authorizes hits, isolates identities and expires successful query results", async () => {
	let now = 0;
	const store = cache("Items");
	bindResource(
		cacheResourceKey(store.name),
		localCache(() => now),
	);
	let identity: string | undefined = "a";
	const scope = vi.fn(() => {
		if (!identity) throw new ApiError("unauthorized", "Sign in");
		return identity;
	});
	let calls = 0;
	const endpoint = query(
		{ cache: { store, ttlSeconds: 2, scope } },
		async () => ++calls,
	);
	const contract = {
		...route,
		cache: { store: store.name, ttlSeconds: 2, scope: "scoped" as const },
	};
	registerEndpointLoader(contract.address, async () => endpoint, contract);
	const client = createModuleClient<typeof endpoint>(contract);
	expect(await endpoint()).toBe(1);
	expect(await client()).toBe(1);
	identity = undefined;
	await expect(client()).rejects.toMatchObject({ code: "unauthorized" });
	identity = "b";
	expect(await client()).toBe(2);
	identity = "a";
	now = 2000;
	expect(await client()).toBe(3);
	expect(scope).toHaveBeenCalledTimes(5);
});

it("consumes quota before cache hits, and returns retry metadata through HTTP and clients", async () => {
	const limiter = rateLimit("Reads", { limit: 2, windowMs: 5000 });
	const store = cache("Items");
	bindResource(
		cacheResourceKey(store.name),
		localCache(() => 0),
	);
	let left = 2;
	const consume = vi.fn(async () => ({
		allowed: left-- > 0,
		remaining: Math.max(0, left),
		retryAfterMs: 1501,
	}));
	bindResource(coordinationResourceKey("rateLimit", limiter.name), {
		rateLimit: () => ({ consume }),
	});
	let calls = 0;
	const endpoint = query(
		{
			rateLimit: { limiter },
			cache: { store, ttlSeconds: 60, scope: "public" },
		},
		async () => ++calls,
	);
	registerEndpointLoader(route.address, async () => endpoint, route);
	const http = createExposedApiSurface([route]);
	const client = createModuleClient<typeof endpoint>(route);
	expect(await client()).toBe(1);
	expect(await (await http.request("/items")).json()).toBe(1);
	const response = await http.request("/items");
	expect(response.status).toBe(429);
	expect(response.headers.get("Retry-After")).toBe("2");
	expect(await response.json()).toMatchObject({
		error: { code: "rate_limited", details: { retryAfterMs: 1501 } },
	});
	const error = await client().catch((error) => failureOf(client, error));
	expect(error).toMatchObject({
		code: "rate_limited",
		status: 429,
		retryAfterMs: 1501,
	});
	expect(consume).toHaveBeenCalledTimes(4);
	expect(calls).toBe(1);
});

it("keeps writes in query scope callbacks and handlers guarded, and never caches a failure", async () => {
	const store = cache("Items");
	bindResource(
		cacheResourceKey(store.name),
		localCache(() => 0),
	);
	let attempt = 0;
	const endpoint = query(
		{
			cache: {
				store,
				ttlSeconds: 60,
				scope: async () => {
					if (!attempt++)
						await store.set("forbidden", "yes", { ttlSeconds: 1 });
					return "allowed";
				},
			},
		},
		async () => {
			if (attempt === 2) await store.delete("forbidden");
			return attempt;
		},
	);
	registerEndpointLoader(route.address, async () => endpoint, route);
	const client = createModuleClient<typeof endpoint>(route);
	await expect(client()).rejects.toThrow("Query operations cannot");
	await expect(client()).rejects.toThrow("Query operations cannot");
	expect(await client()).toBe(3);
	expect(await client()).toBe(3);
});

it("charges command attempts once and stops an exhausted command before its handler", async () => {
	const limiter = rateLimit("Writes", { limit: 1, windowMs: 5000 });
	const contract = {
		...route,
		mode: "command" as const,
		rateLimit: { limiter: limiter.name, scope: "scoped" as const },
	};
	let used = false;
	const scoped = vi.fn(() => ({
		consume: async () => {
			const allowed = !used;
			used = true;
			return { allowed, remaining: 0, retryAfterMs: 400 };
		},
	}));
	bindResource(coordinationResourceKey("rateLimit", limiter.name), {
		rateLimit: scoped,
	});
	const handler = vi.fn(async () => 1);
	const endpoint = command(
		{ rateLimit: { limiter, scope: () => "trusted" } },
		handler,
	);
	registerEndpointLoader(contract.address, async () => endpoint, contract);
	expect(await endpoint()).toBe(1);
	await expect(endpoint()).rejects.toMatchObject({ code: "rate_limited" });
	expect(scoped).toHaveBeenCalledWith("trusted", { limit: 1, windowMs: 5000 });
	expect(handler).toHaveBeenCalledTimes(1);
});

it("uses the validated input for cache keys and separates operations sharing a cache", async () => {
	const store = cache("Items");
	bindResource(
		cacheResourceKey(store.name),
		localCache(() => 0),
	);
	const cachePolicy = { store, ttlSeconds: 30, scope: "public" as const };
	const schema = {
		"~standard": {
			version: 1 as const,
			vendor: "test",
			validate: (raw: unknown) =>
				typeof raw === "string"
					? { value: raw.trim() }
					: { issues: [{ message: "Expected a string" }] },
		},
	};
	const calls = vi.fn(async (value: string) => value);
	const first = query({ cache: cachePolicy, input: schema }, calls);
	const second = query({ cache: cachePolicy, input: schema }, calls);
	const metadata = {
		store: store.name,
		ttlSeconds: 30,
		scope: "public" as const,
	};
	registerEndpointLoader("items.first", async () => first, {
		...route,
		address: "items.first",
		cache: metadata,
	});
	registerEndpointLoader("items.second", async () => second, {
		...route,
		address: "items.second",
		cache: metadata,
	});
	expect(await first(" ax ")).toBe("ax");
	expect(await first("ax")).toBe("ax");
	expect(await first("bx")).toBe("bx");
	expect(await second("ax")).toBe("ax");
	await expect(first(null)).rejects.toMatchObject({ code: "bad_request" });
	expect(calls).toHaveBeenCalledTimes(3);
});

it("continues a query through cache outages and stops it when the quota store is unavailable", async () => {
	const store = cache("Items");
	const limiter = rateLimit("Reads", { limit: 1, windowMs: 1000 });
	const unavailable = async () => {
		throw new Error("unavailable");
	};
	bindResource(cacheResourceKey(store.name), {
		get: unavailable,
		set: unavailable,
	});
	const handler = vi.fn(async () => 1);
	const endpoint = query(
		{
			cache: { store, ttlSeconds: 1, scope: "public" },
			rateLimit: { limiter },
		},
		handler,
	);
	registerEndpointLoader(route.address, async () => endpoint, route);
	const client = createModuleClient<typeof endpoint>(route);
	bindResource(coordinationResourceKey("rateLimit", limiter.name), {
		rateLimit: () => ({ consume: unavailable }),
	});
	await expect(client()).rejects.toThrow("unavailable");
	expect(handler).not.toHaveBeenCalled();
	bindResource(coordinationResourceKey("rateLimit", limiter.name), {
		rateLimit: () => ({
			consume: async () => ({ allowed: true, remaining: 0, retryAfterMs: 0 }),
		}),
	});
	expect(await client()).toBe(1);
	expect(handler).toHaveBeenCalledOnce();
});

it("requires explicit cache visibility and restricts caching to queries", () => {
	const store = cache("Items");
	expect(() =>
		command(
			// @ts-expect-error cached commands would skip their business effects
			{ cache: { store, ttlSeconds: 60, scope: "public" } },
			async () => 1,
		),
	).toThrow("Query caching");
	expect(() =>
		// @ts-expect-error declare whether a response can be shared across callers
		query({ cache: { store, ttlSeconds: 60 } }, async () => 1),
	).toThrow("scope");
	expect(() =>
		query({ cache: { store, ttlSeconds: 0, scope: "public" } }, async () => 1),
	).toThrow("positive integer");
});

it("times cache lookups and runs the named reader only on misses or read failures", async () => {
	const { channel } = await import("node:diagnostics_channel");
	const { reader } = await import("../reader/index.ts");
	const { database } = await import("../database/index.ts");
	const declarations = cache("Items");
	const store = localCache(Date.now);
	let unavailable = false;
	bindResource(cacheResourceKey(declarations.name), {
		...store,
		async get(key: string) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			if (unavailable) throw new Error("offline");
			return store.get(key);
		},
	});
	const read = reader("ListItems", database("Catalog"), async () => 1);
	const endpoint = query(
		{ cache: { store: declarations, scope: "public", ttlSeconds: 60 } },
		async () => read(),
	);
	registerEndpointLoader(route.address, async () => endpoint, {
		...route,
		cache: { store: declarations.name, scope: "public", ttlSeconds: 60 },
	});
	const client = createModuleClient<typeof endpoint>(route);
	const spans: {
		kind: string;
		target: string;
		status: string;
		durationMs: number;
		attributes: { method?: string; database?: string };
	}[] = [];
	const decisions: string[] = [];
	const record = (span: unknown) => spans.push(span as (typeof spans)[number]);
	const count = (metric: unknown) =>
		decisions.push((metric as { decision: string }).decision);
	const stream = channel("telos.trace.span"),
		counters = channel("telos.telemetry.counter");
	stream.subscribe(record);
	counters.subscribe(count);
	try {
		await client();
		await client();
		expect(spans.filter((span) => span.kind === "reader")).toMatchObject([
			{ target: "ListItems", attributes: { database: "Catalog" } },
		]);
		unavailable = true;
		await client();
		expect(decisions).toEqual(["miss", "hit", "error"]);
		const reads = spans.filter(
			(span) => span.kind === "cache" && span.attributes.method === "get",
		);
		expect(reads.map((span) => span.status)).toEqual(decisions);
		expect(reads.every((span) => span.durationMs >= 15)).toBe(true);
		expect(spans.filter((span) => span.kind === "reader")).toHaveLength(2);
		expect(
			spans.filter((span) => span.attributes.method === "set"),
		).toHaveLength(2);
	} finally {
		stream.unsubscribe(record);
		counters.unsubscribe(count);
	}
});
