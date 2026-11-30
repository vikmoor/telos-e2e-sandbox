import { createHmac } from "node:crypto";
import type { ConnectionView } from "telos/platform";
import { useTestApp } from "telos/testing";
import { beforeEach, expect, it } from "vitest";
import { FakeExecutor } from "~registry/ports/executor/executor.fake.ts";
import { FakeGitHub } from "~registry/ports/github/github.fake.ts";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import { call, SESSION_KEY } from "~registry/testing/support.ts";
import { connections } from "../connections/store.ts";

const host = memoryHost();
const gh = new FakeGitHub();
const runner = new FakeExecutor();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { Host: host, GitHub: gh, Executor: runner },
});
beforeEach(() => connections.reset());

async function webhook(
	event: string,
	payload: unknown,
	secret = "hook-secret",
) {
	const body = JSON.stringify(payload);
	return app.request("/github/webhook", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-github-event": event,
			"x-github-delivery": `${event}-${Math.random()}`,
			"x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
		},
		body,
	});
}

it("registers the GitHub App as a connection from the manifest callback, records the installation, and connects a repository", async () => {
	expect((await webhook("ping", {})).status).toBe(404);
	expect(
		(await call(app, "POST", "/github/complete", { code: "bad" })).body,
	).toMatchObject({ error: { code: "rejected" } });
	const manifest = await call<{
		manifest: { hook_attributes: { url: string }; redirect_url: string };
	}>(app, "POST", "/github/manifest", {
		origin: "https://console.example.com/",
	});
	expect(manifest.body.manifest.hook_attributes.url).toBe(
		"https://console.example.com/api/github/webhook",
	);
	expect(manifest.body.manifest.redirect_url).toBe(
		"https://console.example.com/github/callback",
	);
	let listed = await call<{ connections: ConnectionView[] }>(
		app,
		"GET",
		"/connections",
	);
	expect(listed.body.connections).toEqual([
		expect.objectContaining({ id: "github", status: "pending" }),
	]);
	const done = await call<{ slug: string }>(app, "POST", "/github/complete", {
		code: "good-code",
	});
	expect(done.body.slug).toBe("telos-acme");
	listed = await call<{ connections: ConnectionView[] }>(
		app,
		"GET",
		"/connections",
	);
	expect(listed.body.connections[0]).toMatchObject({
		id: "github",
		status: "connected",
		github: { app: { slug: "telos-acme", owner: "acme" } },
	});
	expect(JSON.stringify(listed.body)).not.toMatch(
		/clientId|clientSecret|hook-secret|PRIVATE KEY/u,
	);

	expect(
		(
			await webhook(
				"installation",
				{
					action: "created",
					installation: { id: 77, account: { login: "acme" } },
				},
				"wrong",
			)
		).status,
	).toBe(401);
	expect(
		(
			await webhook("installation", {
				action: "created",
				installation: { id: 77, account: { login: "acme" } },
			})
		).status,
	).toBe(200);
	listed = await call<{ connections: ConnectionView[] }>(
		app,
		"GET",
		"/connections",
	);
	expect(listed.body.connections[0]).toMatchObject({
		status: "verified",
		github: { installation: { id: 77, account: "acme" } },
	});
	const created = await call<{ project: { name: string; directory: string } }>(
		app,
		"POST",
		"/projects",
		{ name: "shop", repository: "acme/shop", directory: "./examples/shop/" },
	);
	expect(created.body.project).toMatchObject({
		name: "shop",
		repository: "acme/shop",
		directory: "examples/shop",
	});
	const repos = await call<{ repositories: { fullName: string }[] }>(
		app,
		"GET",
		"/github/repositories",
	);
	expect(repos.body.repositories.map((r) => r.fullName)).toEqual([
		"acme/shop",
		"acme/site",
	]);
	const dirs = await call<{ branch: string; directories: string[] }>(
		app,
		"GET",
		"/github/repositories/acme/shop/directories",
	);
	expect(dirs.body).toEqual({
		branch: "main",
		directories: [".", "examples/shop"],
	});
});
