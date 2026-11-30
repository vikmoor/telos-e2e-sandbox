import type { ConnectionView } from "telos/platform";
import { useTestApp } from "telos/testing";
import { beforeEach, expect, it } from "vitest";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import { call, SESSION_KEY } from "~registry/testing/support.ts";
import { connections } from "./store.ts";

const host = memoryHost();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { Host: host },
});
beforeEach(() => connections.reset());

type Inventory = {
	connections: ConnectionView[];
	providers: { id: string; label: string; authentication: string }[];
};
const inventory = async () =>
	(await call<Inventory>(app, "GET", "/connections")).body;

it("lists the providers one may connect, and connects an API key only when its service accepts it", async () => {
	const before = await inventory();
	expect(before.connections).toEqual([]);
	expect(before.providers.map((p) => [p.id, p.authentication])).toEqual([
		["aws", "assume-role"],
		["neon", "api-key"],
		["cloudflare", "api-key"],
		["resend", "api-key"],
		["github", "github-app"],
	]);
	const bad = await call(app, "POST", "/connections", {
		provider: "neon",
		value: "nope",
	});
	expect(bad.body).toMatchObject({ error: { code: "rejected" } });
	expect(
		(
			await call(app, "POST", "/connections", {
				provider: "stripe",
				value: "x",
			})
		).status,
	).toBe(404);
	expect(
		(await call(app, "POST", "/connections", { provider: "aws", value: "x" }))
			.status,
	).toBe(404);
	const good = await call<{ connection: ConnectionView; detail: string }>(
		app,
		"POST",
		"/connections",
		{ provider: "neon", value: " good-key ", label: "Main" },
	);
	expect(good.status).toBe(200);
	expect(good.body).toEqual({
		connection: {
			id: "neon",
			provider: "neon",
			label: "Main",
			status: "verified",
			createdAt: "2026-01-01T00:00:00.000Z",
			verifiedAt: "2026-01-01T00:00:00.000Z",
			credential: { type: "api-key" },
		},
		detail: "accepted by neon",
	});
	// The credential is in the record, sealed with everything else, and never in an answer.
	expect(
		JSON.parse(
			(await host.secrets.get(
				"telos-console",
				"connections",
				"connection:neon",
			)) ?? "",
		),
	).toMatchObject({ credential: { type: "api-key", value: "good-key" } });
	expect(JSON.stringify(await inventory())).not.toContain("good-key");
	expect(
		(
			await call(app, "POST", "/connections", {
				provider: "neon",
				value: "good-2",
			})
		).status,
	).toBe(409);
});

it("keeps several accounts of one provider by name, relabels them, replaces credentials, and disconnects", async () => {
	expect(
		(
			await call(app, "POST", "/connections", {
				provider: "neon",
				name: "Work Account",
				value: "good-x",
			})
		).body,
	).toMatchObject({ error: { code: "invalidName" } });
	const work = await call<{ connection: ConnectionView }>(
		app,
		"POST",
		"/connections",
		{ provider: "neon", name: "work", value: "good-work", label: "Work" },
	);
	expect(work.body.connection).toMatchObject({
		id: "neon:work",
		name: "work",
		label: "Work",
	});
	const relabeled = await call<{ connection: ConnectionView }>(
		app,
		"PATCH",
		"/connections/neon:work",
		{ label: "Side project" },
	);
	expect(relabeled.body.connection.label).toBe("Side project");
	expect(
		(await call(app, "PATCH", "/connections/neon:work", { label: "" })).body,
	).toMatchObject({ connection: expect.not.objectContaining({ label: "x" }) });
	// Replacing keeps the identity and rejects a bad new key without losing the old one.
	const rejected = await call(app, "POST", "/connections", {
		provider: "neon",
		name: "work",
		value: "bad",
		replace: true,
	});
	expect(rejected.body).toMatchObject({ error: { code: "rejected" } });
	expect((await connections.get("neon:work"))?.credential).toEqual({
		type: "api-key",
		value: "good-work",
	});
	const replaced = await call<{ connection: ConnectionView }>(
		app,
		"POST",
		"/connections",
		{ provider: "neon", name: "work", value: "good-new", replace: true },
	);
	expect(replaced.body.connection.id).toBe("neon:work");
	expect((await connections.get("neon:work"))?.credential).toEqual({
		type: "api-key",
		value: "good-new",
	});
	expect((await call(app, "DELETE", "/connections/neon:work")).body).toEqual({
		removed: "neon:work",
	});
	expect((await call(app, "DELETE", "/connections/neon:work")).status).toBe(
		404,
	);
	expect((await inventory()).connections.map((c) => c.id)).toEqual(["neon"]);
});

it("lists Cloudflare zones through the stored token and keeps provider accounts at workspace level", async () => {
	expect((await call(app, "GET", "/connections/cloudflare/zones")).status).toBe(
		404,
	);
	await call(app, "POST", "/connections", {
		provider: "cloudflare",
		value: "good-token",
	});
	const zones = await call<{ zones: { id: string; name: string }[] }>(
		app,
		"GET",
		"/connections/cloudflare/zones",
	);
	expect(zones.body.zones.map((z) => z.name)).toEqual([
		"example.com",
		"example.org",
	]);

	// An environment may hold its own credential for a provider; it wins there and nowhere else.
	const scoped = await call<{ connection: ConnectionView }>(
		app,
		"POST",
		"/connections",
		{
			provider: "cloudflare",
			value: "good-prod",
			project: "shop",
			environment: "prod",
		},
	);
	expect(scoped.status).toBe(422);
	expect(await host.secrets.list("shop", "prod")).toEqual([]);
	const prod = await call<{
		connections: (ConnectionView & { source: string })[];
	}>(app, "GET", "/projects/shop/environments/prod/connections");
	expect(prod.body.connections.map((c) => [c.id, c.source])).toEqual([
		["cloudflare", "workspace"],
		["neon", "workspace"],
	]);
	const dev = await call<{
		connections: (ConnectionView & { source: string })[];
	}>(app, "GET", "/projects/shop/environments/dev/connections");
	expect(dev.body.connections.map((c) => [c.id, c.source])).toEqual([
		["cloudflare", "workspace"],
		["neon", "workspace"],
	]);
	// The environment's own secrets list does not show the record as a secret.
	const secrets = await call<{ secrets: { name: string }[] }>(
		app,
		"GET",
		"/projects/shop/environments/prod/secrets",
	);
	expect(secrets.body.secrets).toEqual([]);
	expect(
		(
			await call(app, "DELETE", "/connections/cloudflare", {
				project: "shop",
				environment: "prod",
			})
		).status,
	).toBe(422);
	expect(await host.secrets.list("shop", "prod")).toEqual([]);
	expect((await inventory()).connections.map((c) => c.id)).toEqual([
		"cloudflare",
		"neon",
	]);
});

it("lists a stored record whose provider and credential contradict each other as unusable, saying why", async () => {
	await host.secrets.set(
		"telos-console",
		"connections",
		"connection:aws:odd",
		JSON.stringify({
			id: "aws:odd",
			provider: "aws",
			name: "odd",
			status: "verified",
			createdAt: "2026-01-01T00:00:00.000Z",
			credential: { type: "api-key", value: "secret" },
		}),
	);
	const listed = (await inventory()).connections.find(
		(connection) => connection.id === "aws:odd",
	);
	expect(listed).toEqual({
		id: "aws:odd",
		provider: "aws",
		name: "odd",
		status: "invalid",
		createdAt: "2026-01-01T00:00:00.000Z",
		problem:
			'AWS connections hold a linked role, but this one holds "api-key".',
		credential: { type: "invalid" },
	});
	expect(JSON.stringify(listed)).not.toContain("secret");
	await call(app, "DELETE", "/connections/aws:odd");
	expect((await inventory()).connections.some((c) => c.id === "aws:odd")).toBe(
		false,
	);
});
