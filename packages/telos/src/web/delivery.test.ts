import { expect, it, vi } from "vitest";
import {
	type TenantBinding,
	type WebDelivery,
	webDelivery,
} from "./delivery.ts";
import { manageTenants, tenantChallenge } from "./tenants.ts";

const delivery = {
	tenant: { hosts: ["*.sites.example"] },
	media: { bucket: "my-media" },
	routes: [
		{
			pattern: "/t/images/*",
			origin: "media",
			presets: ["sm", "custom"],
			fallback: "https://images.example",
		},
		{ pattern: "/_astro/*", origin: "assets" },
		{ pattern: "/api/*", origin: "api" },
		{ pattern: "/*", origin: "server" },
	],
} satisfies WebDelivery;
const a = { siteId: "site-a", orgId: "org-a" };
const b = { siteId: "site-b", orgId: "org-b" };

function fixture() {
	const bindings = new Map<string, TenantBinding>([
		["a.sites.example", a],
		["b.sites.example", b],
	]);
	const asset = vi.fn(async (key: string) => new Response(key));
	const server = vi.fn(
		async (request: Request) =>
			new Response(
				JSON.stringify({
					path: new URL(request.url).pathname,
					site: request.headers.get("x-telos-site-id"),
					org: request.headers.get("x-telos-org-id"),
					host: request.headers.get("host"),
					body: await request.text(),
				}),
				{ headers: { "cache-control": "public, max-age=60" } },
			),
	);
	let publicSource = true;
	const media = vi.fn(async (key: string, method: string) => {
		if (key === "media/org-a/public/sm.webp")
			return new Response("cached rendition");
		if (key === "media/org-a/public" && method === "HEAD" && publicSource)
			return new Response();
		if (key === "media/org-a/public/sm.jpg")
			return new Response(null, { status: 403 });
		return new Response(null, { status: 404 });
	});
	const transform = vi.fn(
		async (request: Request) =>
			new Response(request.headers.get("x-source-key")),
	);
	const serve = webDelivery(delivery, "/api", {
		binding: async (host) => bindings.get(host),
		server,
		asset,
		media,
		transform,
		api: async (request) => new Response(new URL(request.url).pathname),
	});
	return {
		serve,
		bindings,
		asset,
		server,
		media,
		transform,
		makeSourcePrivate: () => {
			publicSource = false;
		},
	};
}

it("selects routes in order and rewrites the same SSR path for each verified hostname", async () => {
	const { serve, bindings, server } = fixture();
	const input = (name: string) =>
		new Request(`https://${name}.sites.example/account`, {
			method: "POST",
			body: "posted",
			headers: { "x-telos-site-id": "spoof", "x-telos-host": "spoof" },
		});
	const one = await serve(input("a"));
	const two = await serve(input("b"));
	expect(one.headers.get("cache-control")).toBe("private, no-store");
	expect(two.headers.get("cache-control")).toBe("private, no-store");
	expect(await one.json()).toEqual({
		path: "/site-a/account",
		site: "site-a",
		org: "org-a",
		host: "a.sites.example",
		body: "posted",
	});
	expect(await two.json()).toMatchObject({
		path: "/site-b/account",
		site: "site-b",
		org: "org-b",
	});
	expect(
		await (
			await serve(new Request("https://a.sites.example/_astro/main.css"))
		).text(),
	).toBe("_astro/main.css");
	expect(
		await (
			await serve(new Request("https://a.sites.example/api/items"))
		).text(),
	).toBe("/items");
	expect((await serve(input("unknown"))).status).toBe(404);
	bindings.delete("a.sites.example");
	expect((await serve(input("a"))).status).toBe(404);
	expect(server).toHaveBeenCalledTimes(2);
});

it("restricts media to the binding org and checks the source before transform fallback", async () => {
	const { serve, media, transform } = fixture();
	const get = (host: string, path: string) =>
		serve(
			new Request(`https://${host}.sites.example/t/images/${path}`, {
				headers: {
					"x-source-key": "media/org-b/private",
					"x-require-public": "false",
					cookie: "session=secret",
				},
			}),
		);
	expect(await (await get("a", "sm/org-a/public/file.webp")).text()).toBe(
		"cached rendition",
	);
	expect((await get("b", "sm/org-b/public/file.webp")).status).toBe(404);
	expect((await get("a", "custom/org-a/private/file.webp")).status).toBe(404);
	expect((await get("a", "sm/org-a/some%2fpath/file.webp")).status).toBe(400);
	expect((await get("b", "sm/org-a/public/file.webp")).status).toBe(404);
	expect((await get("a", "sm/org-a/public/file.jpg")).status).toBe(404);
	expect(transform).not.toHaveBeenCalled();
	const transformed = await get("a", "sm/org-a/public/file.png?width=64");
	expect(await transformed.text()).toBe("media/org-a/public");
	expect(transformed.headers.get("cache-control")).toBe("private, no-store");
	const [request] = transform.mock.calls[0] ?? [];
	expect(request?.url).toBe(
		"https://images.example/media/org-a/public/sm.png?width=64",
	);
	expect(request?.headers.get("x-require-public")).toBe("true");
	expect(request?.headers.get("cookie")).toBeNull();
	expect(media).toHaveBeenCalledWith("media/org-b/public", "HEAD");
});

it("requires an alias-covered TXT proof for the specific hostname and tenant identifiers", async () => {
	const host = "a.sites.example";
	const expected = tenantChallenge(host, a);
	const put = vi.fn(async () => {});
	const remove = vi.fn(async () => {});
	const lookup = vi.fn(async () => [
		[expected.value.slice(0, 15), expected.value.slice(15)],
	]);
	const manager = manageTenants(
		{ hosts: ["*.sites.example"], registry: { put, remove } },
		lookup,
	);
	await expect(manager.bind(host, b)).rejects.toThrow("verification failed");
	await expect(manager.bind("a.other.example", a)).rejects.toThrow(
		"Invalid tenant binding",
	);
	expect(put).not.toHaveBeenCalled();
	await manager.bind("A.SITES.EXAMPLE.", a);
	expect(lookup).toHaveBeenCalledWith(expected.name);
	expect(put).toHaveBeenCalledWith(host, a);
	await manager.unbind(host, a);
	expect(remove).toHaveBeenCalledWith(host, a);
});

it("rechecks source visibility and tenancy after delivering a cached variant", async () => {
	const { serve, bindings, makeSourcePrivate, transform } = fixture();
	const url = "https://a.sites.example/t/images/sm/org-a/public/file.webp";
	expect((await serve(new Request(url))).status).toBe(200);
	bindings.delete("a.sites.example");
	expect((await serve(new Request(url))).status).toBe(404);
	bindings.set("a.sites.example", b);
	expect((await serve(new Request(url))).status).toBe(404);
	bindings.set("a.sites.example", a);
	expect((await serve(new Request(url, { method: "HEAD" }))).status).toBe(200);
	makeSourcePrivate();
	expect((await serve(new Request(url))).status).toBe(404);
	expect(transform).not.toHaveBeenCalled();
});
