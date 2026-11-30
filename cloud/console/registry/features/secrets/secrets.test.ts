import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import { call, SESSION_KEY } from "~registry/testing/support.ts";

const host = memoryHost();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { Host: host },
});

it("stores a value on the host and lists names only; values never come back to the browser", async () => {
	expect(
		(
			await call(
				app,
				"PUT",
				"/projects/shop/environments/dev/secrets/NeonApiKey",
				{
					value: "hunter2",
				},
			)
		).status,
	).toBe(204);
	const listed = await call<{ secrets: { name: string }[] }>(
		app,
		"GET",
		"/projects/shop/environments/dev/secrets",
	);
	expect(listed.body.secrets).toEqual([{ name: "NeonApiKey" }]);
	expect(JSON.stringify(listed.body)).not.toContain("hunter2");
	expect(await host.secrets.get("shop", "dev", "NeonApiKey")).toBe("hunter2");
	expect(
		(
			await call(
				app,
				"GET",
				"/projects/shop/environments/dev/secrets/NeonApiKey",
			)
		).status,
	).toBe(404);
	expect(
		(
			await call(
				app,
				"DELETE",
				"/projects/shop/environments/dev/secrets/NeonApiKey",
			)
		).status,
	).toBe(204);
	expect(await host.secrets.get("shop", "dev", "NeonApiKey")).toBeUndefined();
});

it("checks names and refuses empty values", async () => {
	expect(
		(
			await call(
				app,
				"PUT",
				"/projects/shop/environments/dev/secrets/neonApiKey",
				{
					value: "x",
				},
			)
		).body,
	).toMatchObject({ error: { code: "invalidName" } });
	expect(
		(
			await call(
				app,
				"PUT",
				"/projects/shop/environments/dev/secrets/NeonApiKey",
				{
					value: "",
				},
			)
		).body,
	).toMatchObject({ error: { code: "emptyValue" } });
});

it("keeps project secrets apart from any environment's and never returns their values", async () => {
	expect(
		(
			await call(app, "PUT", "/projects/shop/secrets/WebhookUrl", {
				value: "https://hooks.test/x",
			})
		).status,
	).toBe(204);
	const listed = await call<{ secrets: { name: string }[] }>(
		app,
		"GET",
		"/projects/shop/secrets",
	);
	expect(listed.body.secrets).toEqual([{ name: "WebhookUrl" }]);
	expect(JSON.stringify(listed.body)).not.toContain("hooks.test");
	// It is not one of dev's own secrets, and another project does not have it.
	expect(
		(
			await call<{ secrets: unknown[] }>(
				app,
				"GET",
				"/projects/shop/environments/dev/secrets",
			)
		).body.secrets,
	).toEqual([]);
	expect(
		(await call<{ secrets: unknown[] }>(app, "GET", "/projects/notes/secrets"))
			.body.secrets,
	).toEqual([]);
	expect(
		(
			await call(app, "PUT", "/projects/shop/secrets/webhookUrl", {
				value: "x",
			})
		).status,
	).toBe(422);
	expect(
		(await call(app, "PUT", "/projects/shop/secrets/WebhookUrl", { value: "" }))
			.status,
	).toBe(422);
	expect(
		(await call(app, "DELETE", "/projects/shop/secrets/WebhookUrl")).status,
	).toBe(204);
	expect(
		(await call<{ secrets: unknown[] }>(app, "GET", "/projects/shop/secrets"))
			.body.secrets,
	).toEqual([]);
});
