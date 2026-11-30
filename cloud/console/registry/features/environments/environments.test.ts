import { putStoredReceipt } from "telos/platform/fixtures";
import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import {
	call,
	previewOf,
	receiptOf,
	SESSION_KEY,
} from "~registry/testing/support.ts";
import { migrateWorkspace } from "../workspace/migrations.ts";
import type { Environment, Preview } from "./environments.api.ts";

const host = memoryHost();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { Host: host },
});

it("lists declared and deployed environments with their previews counted underneath, never as environments", async () => {
	await host.records.putConfig("shop", {
		version: 5,
		environments: {
			dev: {
				provider: { aws: { region: "us-east-2" } },
				branch: "develop",
				previews: { ttl: "2d" },
			},
			staging: { provider: { aws: { region: "us-east-2" } } },
		},
	});
	await putStoredReceipt(host.records, "shop", receiptOf({ stage: "dev" }));
	await putStoredReceipt(
		host.records,
		"shop",
		receiptOf({
			stage: "prod",
			commit: "f7ab93c1bfab503a829aab8ff8daff674a6fb205",
			webApps: [{ name: "Shop", url: "https://shop.example" }],
		}),
	);
	await putStoredReceipt(
		host.records,
		"shop",
		receiptOf({
			stage: "pr-5",
			target: { kind: "preview", name: "pr-5", environment: "dev" },
		}),
	);
	await host.records.putPreview("shop", previewOf({ name: "pr-5" }));
	// A preview whose removal was cut short after its record went still counts, through its receipt.
	await putStoredReceipt(
		host.records,
		"shop",
		receiptOf({
			stage: "demo",
			target: { kind: "preview", name: "demo", environment: "dev" },
		}),
	);
	await migrateWorkspace();
	const listed = await call<{
		environments: Environment[];
		problems: string[];
	}>(app, "GET", "/projects/shop/environments");
	expect(listed.body.problems).toEqual([]);
	expect(
		listed.body.environments.map((e) => [
			e.name,
			e.configured,
			e.current !== null,
			e.previews,
			e.previewsEnabled,
			e.branch,
		]),
	).toEqual([
		["dev", true, true, 2, true, "develop"],
		["staging", true, false, 0, false, null],
		["prod", false, true, 0, false, null],
	]);
	expect(listed.body.environments[2]?.url).toBe("https://shop.example");
	expect(listed.body.environments[2]?.current?.commit).toBe(
		"f7ab93c1bfab503a829aab8ff8daff674a6fb205",
	);
	expect(listed.body.environments[0]?.current?.commit).toBeUndefined();

	const previews = await call<{ previews: Preview[] }>(
		app,
		"GET",
		"/projects/shop/environments/dev/previews",
	);
	expect(
		previews.body.previews.map((p) => [
			p.name,
			p.origin,
			p.expired,
			p.current !== null,
		]),
	).toEqual([
		["demo", "manual", true, true],
		["pr-5", "pr", false, true],
	]);
	expect(
		(
			await call<{ previews: Preview[] }>(
				app,
				"GET",
				"/projects/shop/environments/prod/previews",
			)
		).body.previews,
	).toEqual([]);
	const one = await call<{ preview: Preview }>(
		app,
		"GET",
		"/projects/shop/previews/pr-5",
	);
	expect(one.body.preview).toMatchObject({
		name: "pr-5",
		environment: "dev",
		number: 5,
	});
	expect((await call(app, "GET", "/projects/shop/previews/nope")).status).toBe(
		404,
	);
});

it("reports a configuration that still needs the project's resources to be read fully", async () => {
	await host.records.putConfig("legacy", {
		version: 2,
		environments: {
			dev: {
				provider: { aws: { region: "us-east-2" } },
				databases: { neon: {} },
				branch: "main",
			},
		},
	} as unknown as Parameters<typeof host.records.putConfig>[1]);
	const listed = await call<{
		environments: Environment[];
		problems: string[];
	}>(app, "GET", "/projects/legacy/environments");
	// The environments it configures still exist, though their settings cannot be read until it is upgraded.
	expect(listed.body.environments).toMatchObject([
		{ name: "dev", configured: true, branch: null },
	]);
	expect(listed.body.problems).toEqual([
		expect.stringContaining("This workspace needs a configuration migration"),
	]);
});
