import type { ConnectionView } from "telos/platform";
import { useTestApp } from "telos/testing";
import { beforeAll, expect, it } from "vitest";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import { call, SESSION_KEY } from "~registry/testing/support.ts";
import { migrateWorkspace } from "../workspace/migrations.ts";

/** A workspace written by earlier consoles: linked accounts, bare API keys, and custom secrets side by side. */
const host = memoryHost();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { Host: host },
});
beforeAll(async () => {
	await host.secrets.set(
		"telos-console",
		"accounts",
		"legacy",
		JSON.stringify({
			name: "legacy",
			region: "us-east-2",
			roleName: "telos-link-legacy",
			externalId: "private-external-id",
			createdAt: "then",
			verifiedAt: "now",
			roleArn: "arn:aws:iam::111111111111:role/telos-link-legacy",
		}),
	);
	await host.secrets.set(
		"telos-console",
		"connections",
		"NeonApiKeyLegacy",
		"private-api-key",
	);
	await host.secrets.set(
		"telos-console",
		"connections",
		"StripeCustom",
		"private-custom",
	);
});

it("brings the workspace onto connection records once, without exposing credentials", async () => {
	await migrateWorkspace();
	const listed = await call<{ connections: ConnectionView[] }>(
		app,
		"GET",
		"/connections",
	);
	expect(listed.body.connections.map((c) => [c.id, c.status])).toEqual([
		["aws:legacy", "verified"],
		["neon:legacy", "connected"],
	]);
	expect(JSON.stringify(listed.body)).not.toMatch(
		/private-external-id|private-api-key|private-custom|StripeCustom/u,
	);
	expect(await host.secrets.list("telos-console", "accounts")).toEqual([]);
	expect(await host.secrets.list("telos-console", "connections")).toEqual([
		"StripeCustom",
		"connection:aws:legacy",
		"connection:neon:legacy",
	]);
	// Custom shared secrets stay plain secrets, listed by name only.
	const shared = await call<{ secrets: { name: string }[] }>(
		app,
		"GET",
		"/secrets",
	);
	expect(shared.body.secrets).toEqual([{ name: "StripeCustom" }]);
});
