import { createRequire } from "node:module";
import { afterEach, expect, it, vi } from "vitest";

type HeadersByName = Record<string, { value: string }[]>;
type EdgeRequest = {
	method: string;
	uri: string;
	querystring: string;
	headers: HeadersByName;
	origin: { custom: { domainName: string; customHeaders: HeadersByName } };
};

const { byteDelivery } = createRequire(import.meta.url)("./web-edge.cjs") as {
	byteDelivery(
		routes: { pattern: string; origin: string }[],
	): (event: {
		Records: { cf: { request: EdgeRequest } }[];
	}) => Promise<unknown>;
};

const deliver = byteDelivery([
	{ pattern: "/assets/server", origin: "server" },
	{ pattern: "/assets/*", origin: "assets" },
	{ pattern: "/media/*", origin: "media" },
	{ pattern: "/files/*", origin: "files" },
	{ pattern: "/*", origin: "server" },
]);

function request(uri = "/assets/large.bin", method = "GET") {
	return {
		uri,
		method,
		querystring: "viewer=ignored-for-storage",
		headers: {
			"x-telos-host": [{ value: "tenant.example" }],
			cookie: [{ value: "viewer-cookie" }],
			via: [{ value: "1.1 cloudfront" }],
			range: [{ value: "bytes=50-99" }],
		},
		origin: {
			custom: {
				domainName: "regional.example",
				customHeaders: { "x-telos-origin": [{ value: "secret" }] },
			},
		},
	};
}

const invoke = (incoming: EdgeRequest) =>
	deliver({ Records: [{ cf: { request: incoming } }] });

afterEach(() => vi.unstubAllGlobals());

it("authorizes stored objects and replaces the origin without returning the storage URL to the viewer", async () => {
	const fetch = vi.fn(
		async () =>
			new Response(null, {
				status: 204,
				headers: {
					"x-telos-object":
						"https://bucket.s3.us-east-1.amazonaws.com/assets/large.bin?X-Amz-Signature=signature",
				},
			}),
	);
	vi.stubGlobal("fetch", fetch);
	const incoming = request();
	expect(await invoke(incoming)).toBe(incoming);
	expect(fetch).toHaveBeenCalledWith(
		"https://regional.example/assets/large.bin",
		expect.objectContaining({
			method: "GET",
			headers: {
				"x-telos-origin": "secret",
				"x-telos-host": "tenant.example",
				"x-telos-object-probe": "1",
			},
		}),
	);
	expect(incoming.origin.custom).toMatchObject({
		domainName: "bucket.s3.us-east-1.amazonaws.com",
		customHeaders: {},
	});
	expect(incoming.headers).toEqual({
		host: [{ value: "bucket.s3.us-east-1.amazonaws.com" }],
		via: [{ value: "1.1 cloudfront" }],
		range: [{ value: "bytes=50-99" }],
	});
	expect(incoming.querystring).toBe("X-Amz-Signature=signature");
	const head = request("/assets/large.bin", "HEAD");
	await invoke(head);
	expect(head.headers).toEqual({
		host: [{ value: "bucket.s3.us-east-1.amazonaws.com" }],
		via: [{ value: "1.1 cloudfront" }],
	});
});

it("preserves route precedence and delegates legacy misses while rejecting unbound tenants", async () => {
	const fetch = vi.fn(async () => new Response(null, { status: 404 }));
	vi.stubGlobal("fetch", fetch);
	const server = request("/assets/server");
	expect(await invoke(server)).toBe(server);
	expect(fetch).not.toHaveBeenCalled();
	expect(await invoke(request())).toMatchObject({ status: "404" });
	expect(await invoke(request("/files/id/image/card"))).toMatchObject({
		status: "404",
	});
	fetch.mockImplementationOnce(async () => new Response(null, { status: 202 }));
	const legacy = request("/media/sm/org/object/file.webp");
	expect(await invoke(legacy)).toBe(legacy);
	expect(legacy.origin.custom.domainName).toBe("regional.example");
	expect(legacy.headers).toMatchObject({
		"x-telos-legacy-transform": [{ value: "1" }],
	});
});
