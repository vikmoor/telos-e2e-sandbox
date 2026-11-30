import { putStoredReceipt } from "telos/platform/fixtures";
import { useTestApp } from "telos/testing";
import { beforeEach, expect, it } from "vitest";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import {
	call,
	catalogOf,
	receiptOf,
	SESSION_KEY,
	savedConfig,
} from "~registry/testing/support.ts";
import { withDomains } from "../../../web/src/domainSettings.ts";
import { saveProject } from "../projects/projects.ts";
import { migrateWorkspace } from "../workspace/migrations.ts";
import { documentRevision } from "./settings.ts";

const host = memoryHost();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { Host: host },
});

beforeEach(async () => {
	for (const name of ["shop", "legacy"])
		await saveProject({ name, repository: "acme/shop" });
});

type Config = {
	version: number;
	environments: Record<string, { previews?: unknown; services?: unknown }>;
	updatedAt?: string;
};

it("keeps a validated version 5 config document per project", async () => {
	const empty = await call(app, "GET", "/projects/shop/config");
	expect(empty.status).toBe(200);
	expect(empty.body).toEqual({
		config: null,
		problems: [],
		revision: documentRevision(undefined),
	});
	expect(await host.records.getConfig("shop")).toBeUndefined();
	const bad = await call(app, "PUT", "/projects/shop/config", {
		revision: documentRevision(undefined),
		config: { version: 5, environments: { dev: { provider: { nope: {} } } } },
	});
	expect(bad.body).toMatchObject({
		error: {
			code: "invalidConfig",
			details: [expect.stringContaining('unknown provider "nope"')],
		},
	});
	// Databases are resources of their own: a placement for one is refused, not stored.
	const placed = await call(app, "PUT", "/projects/shop/config", {
		revision: documentRevision(undefined),
		config: {
			version: 5,
			environments: {
				dev: {
					provider: { aws: { region: "us-east-2" } },
					services: { databases: { Shop: { neon: {} } } },
					branch: "develop",
				},
			},
		},
	});
	expect(placed.status).toBe(422);
	expect(placed.body).toMatchObject({
		error: {
			code: "invalidConfig",
			details: [
				expect.stringContaining("a database is a resource, not a service"),
			],
		},
	});
	expect(await host.records.getConfig("shop")).toBeUndefined();
	const saved = await call<{ config: Config }>(
		app,
		"PUT",
		"/projects/shop/config",
		{
			revision: documentRevision(undefined),
			config: {
				version: 5,
				environments: {
					dev: {
						provider: { aws: { region: "us-east-2", connection: "aws:prod" } },
						dns: { cloudflare: { connection: "cloudflare:work" } },
						bindings: { databases: { Shop: "Orders" } },
						branch: "develop",
						previews: { ttl: "3d" },
					},
				},
			},
		},
	);
	expect(saved.status).toBe(200);
	expect(saved.body.config.updatedAt).toBe("2026-01-01T00:00:00.000Z");
	const got = await call<{ config: Config; problems: string[] }>(
		app,
		"GET",
		"/projects/shop/config",
	);
	expect(got.body.config.version).toBe(5);
	expect(Object.keys(got.body.config.environments)).toEqual(["dev"]);
	expect(got.body.config.environments.dev?.previews).toEqual({ ttl: "3d" });
	// Connection references are stored as written; nothing is translated or copied.
	expect(await host.records.getConfig("shop")).toMatchObject({
		environments: {
			dev: {
				provider: { aws: { region: "us-east-2", connection: "aws:prod" } },
				dns: { cloudflare: { connection: "cloudflare:work" } },
				bindings: { databases: { Shop: "Orders" } },
			},
		},
	});
});

it("migrates earlier documents explicitly once the project's resources are known", async () => {
	await host.records.putConfig("legacy", {
		version: 1,
		stages: {
			dev: {
				provider: { aws: { region: "us-east-2" } },
				databases: { neon: {} },
			},
		},
		previews: { from: "dev", ttl: "2d" },
	} as unknown as Parameters<typeof host.records.putConfig>[1]);
	const held = await call<{ config: Config | null; problems: string[] }>(
		app,
		"GET",
		"/projects/legacy/config",
	);
	expect(held.body.config).toBeNull();
	expect(held.body.problems).toHaveLength(1);
	await host.records.putCatalog(
		"legacy",
		"fp-1",
		catalogOf({
			application: "legacy",
			databases: [
				{ name: "Shop", migrations: [], fingerprint: "d" },
				{ name: "Reports", migrations: [], fingerprint: "e" },
			],
		}),
	);
	await putStoredReceipt(host.records, "legacy", {
		...receiptOf(),
		application: "legacy",
	});
	await migrateWorkspace();
	const upgraded = await call<{ config: Config; problems: string[] }>(
		app,
		"GET",
		"/projects/legacy/config",
	);
	expect(upgraded.body.problems).toEqual([]);
	expect(upgraded.body.config).toEqual({
		version: 5,
		environments: {
			dev: {
				// The kind-level database placement is gone: databases are resources now.
				provider: { aws: { region: "us-east-2" } },
				previews: { ttl: "2d" },
			},
		},
	});
	// Saving writes the upgraded shape.
	await call(app, "PUT", "/projects/legacy/config", {
		revision: documentRevision(await host.records.getConfig("legacy")),
		config: {
			...upgraded.body.config,
			environments: {
				dev: { ...upgraded.body.config.environments.dev, branch: "main" },
			},
		},
	});
	expect((await host.records.getConfig("legacy"))?.version).toBe(5);
});

it("saves domain controls with conflict and URL validation", async () => {
	const original = {
		version: 5 as const,
		environments: {
			dev: {
				branch: "main",
				provider: { aws: { region: "us-east-2" } },
				previews: { ttl: "7d", max: 3, data: "fork" as const },
			},
			staging: {
				branch: "staging",
				provider: { aws: { region: "eu-west-1" } },
			},
		},
	};
	await host.records.putConfig("shop", original);
	const revision = documentRevision(original);
	const settings = {
		url: "https://{stage}.telos.example.com",
		dns: "cloudflare" as const,
		connection: "cloudflare",
		zoneId: "zone-id",
	};
	const path = "/projects/shop/environments/dev";
	expect(
		(
			await call(app, "PUT", path, {
				revision,
				spec: withDomains(original.environments.dev, {
					...settings,
					url: "https://example.com/path",
				}),
			})
		).status,
	).toBe(422);
	const request = {
		revision,
		spec: withDomains(original.environments.dev, settings),
	};
	expect((await call(app, "PUT", path, request)).status).toBe(200);
	const saved = await savedConfig(host, "shop");
	expect(saved?.environments.dev).toEqual(request.spec);
	expect(saved?.environments.staging).toEqual(original.environments.staging);
	expect((await call(app, "PUT", path, request)).status).toBe(409);
});

it("keeps preview names from environments and pull request preview names from previews.prefix", async () => {
	await saveProject({ name: "reserved", repository: "acme/shop" });
	await host.records.putPreview("reserved", {
		name: "demo",
		environment: "dev",
		origin: "manual",
		createdAt: "2026-01-01T00:00:00.000Z",
		expiresAt: "2026-02-01T00:00:00.000Z",
		resources: [],
	});
	const environment = (extra: object = {}) => ({
		provider: { aws: { region: "us-east-2" } },
		branch: "main",
		...extra,
	});
	const save = (environments: object) =>
		call(app, "PUT", "/projects/reserved/config", {
			revision: documentRevision(undefined),
			config: { version: 5, environments },
		});
	expect((await save({ demo: environment() })).body).toMatchObject({
		error: {
			code: "invalidConfig",
			details: [expect.stringContaining('"demo" is a preview of dev')],
		},
	});
	expect((await save({ "pr-4": environment() })).body).toMatchObject({
		error: {
			details: [
				'"pr-4": names of the form pr-<number> are reserved for pull request previews.',
			],
		},
	});
	expect(
		(await save({ dev: environment({ previews: { prefix: "pv-" } }) })).body,
	).toMatchObject({
		error: {
			details: [
				expect.stringContaining("previews.prefix is not set in the console"),
			],
		},
	});
	expect(await host.records.getConfig("reserved")).toBeUndefined();
});
