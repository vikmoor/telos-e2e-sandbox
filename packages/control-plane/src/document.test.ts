import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ConfigDocument,
	defineTelosConfig,
	type LegacyConfigDocument,
	needsComponentNames,
	type Provider,
	retiredSettingProblems,
	upgradeConfigDocument,
	validateConfigDocument,
	writeConnection,
} from "telos/platform";
import { describe, expect, it } from "vitest";
import { materializeConfig, materializeProvider } from "./document.ts";
import { localHost } from "./local-host.ts";

const ROOT = join(import.meta.dirname, "..", "..", "..", "examples", "shop");

const names = {
	runtimes: ["application"],
	databases: ["Shop", "Reports"],
	webApps: ["Shop"],
};

const shape = {
	application: "shop",
	stage: "dev",
	databases: [{ name: "Shop" }],
	runtimes: [],
	webApps: [],
	secrets: [],
};

describe("validateConfigDocument", () => {
	it("accepts a well-formed document", () => {
		expect(
			validateConfigDocument({
				version: 5,
				environments: {
					local: { provider: { local: { port: 4000 } } },
					dev: {
						provider: { aws: { region: "us-east-2" } },
						services: { webApps: { Shop: { aws: { region: "us-east-1" } } } },
						bindings: { databases: { Shop: "Orders" } },
						dns: { cloudflare: { zoneId: "z" } },
						branch: "develop",
						deploy: "on-push",
						previews: { ttl: "7d", url: "https://{stage}.preview.example.com" },
					},
					prod: {
						provider: { aws: { region: "us-east-2" } },
						branch: "main",
						previews: { data: "fresh" },
					},
				},
			}),
		).toEqual([]);
	});

	it("upgrades a version 1 document: the policy moves under its base, kinds become placements, and database placements are dropped", () => {
		expect(
			upgradeConfigDocument(
				{
					version: 1,
					stages: {
						dev: { provider: { aws: {} }, databases: { neon: {} } },
						prod: {
							provider: { aws: {} },
							databases: { neon: {} },
							resources: { Reports: { aws: {} }, Shop: { aws: {} } },
						},
					},
					previews: { from: "dev", ttl: "2d" },
					updatedAt: "t",
				},
				names,
			),
		).toEqual({
			version: 5,
			environments: {
				dev: {
					provider: { aws: {} },
					previews: { ttl: "2d" },
				},
				prod: {
					provider: { aws: {} },
					// A bare name went under every kind that declares it and the provider can fill; the database half is dropped.
					services: {
						webApps: { Shop: { aws: {} } },
					},
				},
			},
			updatedAt: "t",
		});
	});

	it("upgrades a version 3 document by dropping database placements and keeping the rest", () => {
		const v3 = {
			version: 3,
			environments: {
				dev: {
					provider: { aws: {} },
					resources: { databases: { Shop: { neon: {} } } },
					bindings: { databases: { Shop: "Orders" } },
					branch: "develop",
				},
				prod: {
					provider: { aws: {} },
					resources: {
						databases: { Shop: { neon: {} } },
						runtimes: { application: { aws: { region: "us-east-1" } } },
					},
				},
				odd: "not an environment",
			},
			updatedAt: "t",
		};
		const before = JSON.stringify(v3);
		expect(upgradeConfigDocument(v3)).toEqual({
			version: 5,
			environments: {
				dev: {
					provider: { aws: {} },
					bindings: { databases: { Shop: "Orders" } },
					branch: "develop",
				},
				prod: {
					provider: { aws: {} },
					services: {
						runtimes: { application: { aws: { region: "us-east-1" } } },
					},
				},
				odd: "not an environment",
			},
			updatedAt: "t",
		});
		// Pure: the input is untouched.
		expect(JSON.stringify(v3)).toBe(before);
		const current = { version: 5, environments: {} };
		expect(upgradeConfigDocument(current)).toBe(current);
		const unknown = { version: 9, environments: {} };
		expect(upgradeConfigDocument(unknown)).toBe(unknown);
	});

	it("upgrades a version 2 document without kinds on its own, and holds one with kinds until it has names", () => {
		const plain = {
			version: 2,
			environments: { dev: { provider: { aws: {} }, branch: "main" } },
		};
		expect(needsComponentNames(plain)).toBe(false);
		expect(upgradeConfigDocument(plain)).toEqual({
			version: 5,
			environments: { dev: { provider: { aws: {} }, branch: "main" } },
		});
		const kinds = {
			version: 2,
			environments: { dev: { provider: { aws: {} }, databases: { neon: {} } } },
		};
		expect(needsComponentNames(kinds)).toBe(true);
		expect(upgradeConfigDocument(kinds)).toBe(kinds);
		expect(validateConfigDocument(kinds)).toEqual([
			"This document gives whole kinds (databases, runtimes, webApps) a provider; the application's declared resources are needed to upgrade it. Deploy once, or say what each one runs on by name.",
		]);
		expect(validateConfigDocument(kinds, names)).toEqual([]);
	});

	it("lists every problem at once", () => {
		const problems = validateConfigDocument({
			version: 5,
			environments: {
				Prod: { provider: { aws: { region: "x" }, neon: {} }, branch: "main" },
				dev: {
					provider: { nope: {} },
					databases: { cloudflare: {} },
					extra: 1,
					branch: "main",
					deploy: "sometimes",
					previews: { ttl: "soon", url: "http://x", data: "copy" },
				},
				ops: { provider: { aws: { region: "x" } }, deploy: "on-push" },
				"pr-old": { provider: { aws: { region: "x" } } },
			},
		});
		expect(problems).toEqual([
			'Environment name "Prod" must be lowercase kebab-case.',
			'Environment "Prod" provider must name exactly one provider, such as { aws: { region: "us-east-2" } }.',
			'Environment "dev" provider: unknown provider "nope". Known: aws, local, neon, upstash, external, cloudflare, route53.',
			'Environment "dev" tracks branch "main", which "Prod" already tracks. One environment per branch.',
			'Environment "dev": deploy must be "manual" or "on-push".',
			'TTL "soon" must be a whole number of hours or days, such as "36h" or "7d".',
			'previews.url "http://x" must look like https://{stage}.preview.example.com: https, {stage} as the whole first label, no path.',
			'Environment "dev" previews.data must be "fork" or "fresh".',
			'Environment "dev": unknown field "databases".',
			'Environment "dev": unknown field "extra".',
			'Environment "ops": deploy "on-push" needs a branch to watch.',
			'Environment "pr-old" starts with "pr-", the preview prefix of "dev".',
		]);
	});

	it("still reports a legacy policy pointing nowhere", () => {
		expect(
			validateConfigDocument({
				version: 1,
				stages: { dev: { provider: { aws: { region: "x" } } } },
				previews: { from: "missing" },
			}),
		).toEqual(["previews.from must name a declared environment."]);
	});
});

describe("validateConfigDocument connections", () => {
	it("checks connection references", () => {
		expect(
			validateConfigDocument({
				version: 5,
				environments: {
					a: { provider: { aws: { region: "x", connection: "work" } } },
					b: {
						provider: { aws: { region: "x" } },
						services: {
							webApps: { Shop: { aws: { connection: "Bad Name" } } },
						},
					},
					c: {
						provider: { aws: { region: "x" } },
						services: {
							webApps: { Shop: { aws: { connection: "aws:work" } } },
						},
						dns: { route53: { connection: "aws:dns" } },
					},
					d: {
						provider: { aws: { connection: "neon:work" } },
						services: {
							runtimes: {
								application: {
									aws: { connection: "aws:prod", assumeRole: {} },
								},
							},
							webApps: {
								Shop: { aws: { connection: "aws:prod", account: "prod" } },
							},
						},
						dns: {
							cloudflare: { connection: "cloudflare:x", tokenSecret: "T" },
						},
					},
				},
			}),
		).toEqual([
			'Environment "b" services.webApps.Shop: connection must be a name such as "work" or "aws:work".',
			'Environment "d" provider: connection must belong to aws.',
			'Environment "d" dns: connection cannot be combined with account or explicit credentials.',
			'Environment "d" services.runtimes.application: connection cannot be combined with account or explicit credentials.',
			'Environment "d" services.webApps.Shop: connection cannot be combined with account or explicit credentials.',
		]);
	});
});

describe("retired preview settings", () => {
	it("reads a stored document carrying previews.branches without it, and refuses it wherever settings are written", () => {
		const stored = {
			version: 5,
			environments: {
				dev: {
					provider: { aws: { region: "x" } },
					previews: { branches: "*", max: 0 },
				},
			},
		};
		// Read: dropped, so a stored or frozen document still deploys.
		expect(upgradeConfigDocument(stored)).toEqual({
			version: 5,
			environments: {
				dev: { provider: { aws: { region: "x" } }, previews: { max: 0 } },
			},
		});
		expect(validateConfigDocument(stored)).toEqual([
			'Environment "dev" previews.max must be a whole number of at least 1.',
		]);
		const refusal =
			'Environment "dev" previews.branches is not supported: previews are made for pull requests. Remove it.';
		// Written: refused.
		expect(retiredSettingProblems(stored)).toEqual([refusal]);
		expect(() =>
			defineTelosConfig({
				environments: {
					dev: {
						provider: { name: "local", supports: [], deploy: async () => ({}) },
						previews: { branches: "*" },
					},
				},
			} as never),
		).toThrow(refusal);
		// A document without it is read as given.
		const plain = { version: 5, environments: {} };
		expect(upgradeConfigDocument(plain)).toBe(plain);
	});
});

describe("validateConfigDocument placement", () => {
	it("accepts runtimes and web apps placed on providers that can hold their kind", () => {
		expect(
			validateConfigDocument(
				{
					version: 5,
					environments: {
						prod: {
							provider: { aws: { region: "us-east-2" } },
							services: {
								runtimes: { application: { aws: { region: "us-east-1" } } },
								webApps: { Shop: { aws: { region: "us-east-2" } } },
							},
						},
					},
				},
				names,
			),
		).toEqual([]);
	});

	it("rejects a database listed as a service: databases are resources of their own", () => {
		const listed = { databases: { Shop: { neon: {} } } };
		const environment = (field: "services" | "resources") => ({
			environments: {
				dev: { provider: { aws: { region: "us-east-2" } }, [field]: listed },
			},
		});
		expect(
			validateConfigDocument({ version: 5, ...environment("services") }, names),
		).toEqual([
			`Environment "dev" services.databases: a database is a resource, not a service; add it from the environment's canvas in Telos Console.`,
		]);
		// An earlier document said the same thing when it meant something; upgrading drops it.
		expect(
			validateConfigDocument(
				{ version: 3, ...environment("resources") },
				names,
			),
		).toEqual([]);
		// A version 4 document only called the field `resources`; the entry is still refused.
		expect(
			validateConfigDocument(
				{ version: 4, ...environment("resources") },
				names,
			),
		).toHaveLength(1);
		expect(
			upgradeConfigDocument({
				version: 4,
				environments: {
					dev: {
						provider: { aws: {} },
						resources: { webApps: { Shop: { aws: {} } } },
					},
				},
			}),
		).toEqual({
			version: 5,
			environments: {
				dev: {
					provider: { aws: {} },
					services: { webApps: { Shop: { aws: {} } } },
				},
			},
		});
	});

	it("rejects placements for undeclared resources, wrong kinds, and bad shapes", () => {
		expect(
			validateConfigDocument(
				{
					version: 5,
					environments: {
						prod: {
							provider: { aws: { region: "us-east-2" } },
							services: {
								webApps: { Ghost: { aws: {} }, Shop: { nope: {} } },
								runtimes: { application: { neon: {} } },
								ports: { x: { aws: {} } },
							},
						},
						dev: { provider: { aws: { region: "x" } }, services: [] },
						ops: {
							provider: { aws: { region: "x" } },
							services: { runtimes: [] },
						},
					},
				},
				names,
			),
		).toEqual([
			'Environment "prod" services.webApps.Ghost: the application declares no web app named "Ghost". Declared: Shop.',
			'Environment "prod" services.webApps.Shop: unknown provider "nope". Known: aws, local, neon, upstash, external, cloudflare, route53.',
			'Environment "prod" services.runtimes.application: provider "neon" cannot run runtimes.',
			'Environment "prod" services.ports: only runtimes and webApps can be given a provider, then by name.',
			'Environment "dev" services must be an object of runtimes and webApps, each mapping service names to providers.',
			'Environment "ops" services.runtimes must be an object of service name to provider.',
		]);
	});

	it("checks only structure when the application's resources are unknown", () => {
		expect(
			validateConfigDocument({
				version: 5,
				environments: {
					prod: {
						provider: { aws: { region: "us-east-2" } },
						services: { webApps: { Anything: { aws: {} } } },
					},
				},
			}),
		).toEqual([]);
	});
});

async function workspace() {
	const host = localHost(mkdtempSync(join(tmpdir(), "telos-doc-")));
	await writeConnection(host, {
		id: "aws:staging",
		provider: "aws",
		name: "staging",
		status: "verified",
		createdAt: "t",
		verifiedAt: "2026-01-01T00:00:00.000Z",
		credential: {
			type: "assume-role",
			region: "eu-west-1",
			roleName: "telos-link-staging",
			externalId: "ext",
			accountId: "222222222222",
			roleArn: "arn:aws:iam::222222222222:role/telos-link-staging",
		},
	});
	await writeConnection(host, {
		id: "neon:work",
		provider: "neon",
		name: "work",
		status: "verified",
		createdAt: "t",
		credential: { type: "api-key", value: "work-key" },
	});
	await writeConnection(host, {
		id: "cloudflare:side-project",
		provider: "cloudflare",
		name: "side-project",
		status: "connected",
		createdAt: "t",
		credential: { type: "api-key", value: "token" },
	});
	return host;
}

describe("materializeConfig", () => {
	it("preserves explicit tracing settings and rejects nonboolean values", async () => {
		for (const tracing of [true, false]) {
			const config = await materializeConfig(
				{
					version: 5,
					environments: {
						dev: { provider: { aws: { region: "us-east-2" } }, tracing },
					},
				},
				{ root: ROOT, names },
			);
			expect(config.environments.dev?.tracing).toBe(tracing);
		}
		expect(
			validateConfigDocument({
				version: 5,
				environments: {
					dev: { provider: { aws: {} }, tracing: "yes" as unknown as boolean },
				},
			}),
		).toContain("dev: tracing must be a boolean.");
	});
	it("materializes runtime sizing independently of inherited placement", async () => {
		const config = await materializeConfig(
			{
				version: 5,
				environments: {
					dev: {
						provider: { aws: { region: "us-east-2" } },
						runtimeSettings: {
							application: { memoryMb: 1536, timeoutSeconds: 90 },
						},
					},
				},
			},
			{ root: ROOT, names },
		);
		expect(config.environments.dev?.services?.runtimes?.application?.name).toBe(
			"aws",
		);
		expect(config.environments.dev?.services?.databases).toBeUndefined();
		expect(
			validateConfigDocument(
				{
					version: 5,
					environments: {
						dev: {
							provider: { aws: { region: "us-east-2" } },
							runtimeSettings: { missing: { memoryMb: 20 } },
						},
					},
				},
				names,
			),
		).toEqual(
			expect.arrayContaining([
				expect.stringContaining("unknown runtime"),
				expect.stringContaining("memoryMb"),
			]),
		);
	});

	it("builds providers from their packages and resolves connections into credentials", async () => {
		const host = await workspace();
		const document: LegacyConfigDocument = {
			version: 1,
			stages: {
				local: { provider: { local: { port: 4100 } } },
				staging: {
					provider: { aws: { region: "eu-west-1", account: "staging" } },
					databases: { neon: { region: "aws-eu-west-1", connection: "work" } },
					dns: { cloudflare: { zoneId: "zone" } },
				},
				legacy: {
					provider: { aws: { region: "us-east-1" } },
					databases: { external: { Shop: { urlSecret: "ShopUrl" } } },
				},
				work: {
					provider: { aws: { region: "us-east-1" } },
					resources: {
						Shop: { neon: { connection: "neon:work" } },
						application: { aws: { region: "us-east-1" } },
					},
					dns: { cloudflare: { connection: "side-project" } },
				},
			},
			previews: { from: "staging", ttl: "2d" },
		};
		const config = await materializeConfig(document, {
			root: ROOT,
			host,
			names,
		});
		expect(Object.keys(config.environments)).toEqual([
			"local",
			"staging",
			"legacy",
			"work",
		]);
		expect(config.environments.local?.provider.name).toBe("local");
		expect(config.environments.staging?.provider.name).toBe("aws");
		// Databases are resources of their own: what earlier documents placed materializes as nothing.
		expect(config.environments.staging?.services).toBeUndefined();
		expect(config.environments.staging?.dns?.name).toBe("cloudflare");
		expect(config.environments.legacy?.services).toBeUndefined();
		// The bare name "Shop" meant the database only: neon cannot hold web apps.
		expect(config.environments.work?.services?.webApps).toBeUndefined();
		expect(config.environments.work?.services?.databases).toBeUndefined();
		expect(
			config.environments.work?.services?.runtimes?.application?.name,
		).toBe("aws");
		// API keys are read through the connection, never copied into config.
		const neon = (await materializeProvider(
			{ neon: { connection: "neon:work" } },
			{ root: ROOT, host, where: "database Shop" },
		)) as Provider;
		expect(neon.requiredSecrets?.(shape)).toEqual(["connection:neon:work"]);
		expect(config.environments.work?.dns?.requiredSecrets).toEqual([
			"connection:cloudflare:side-project",
		]);
		expect(config.environments.staging?.previews).toEqual({ ttl: "2d" });
		expect(config.host).toBe(host);
	});

	it("refuses a connection that is not connected, an unverified account, and a document with problems", async () => {
		const host = await workspace();
		await writeConnection(host, {
			id: "aws:pending",
			provider: "aws",
			name: "pending",
			status: "pending",
			createdAt: "t",
			credential: {
				type: "assume-role",
				region: "us-east-1",
				roleName: "r",
				externalId: "e",
			},
		});
		const attempt = (environment: Record<string, unknown>) =>
			materializeConfig(
				{
					version: 5,
					environments: { prod: environment },
				} as unknown as ConfigDocument,
				{ root: ROOT, host, names },
			);
		await expect(
			attempt({ provider: { aws: { region: "us-east-1", account: "prod" } } }),
		).rejects.toThrow(/connection "aws:prod" is not connected/u);
		await expect(
			attempt({
				provider: { aws: { region: "us-east-1", connection: "aws:pending" } },
			}),
		).rejects.toThrow(/not connected/u);
		await expect(
			attempt({
				provider: { aws: {} },
				dns: { cloudflare: { connection: "cloudflare:other" } },
			}),
		).rejects.toThrow(/connection "cloudflare:other" is not connected/u);
		await expect(
			attempt({
				provider: { aws: {} },
				services: { databases: { Shop: { neon: {} } } },
			}),
		).rejects.toThrow(/a database is a resource, not a service/u);
		await expect(attempt({ provider: { nope: {} } })).rejects.toThrow(
			/unknown provider "nope"/u,
		);
	});

	it("needs the application's resources to read a document that still places kinds", async () => {
		const host = await workspace();
		await expect(
			materializeConfig(
				{
					version: 2,
					environments: {
						dev: { provider: { aws: {} }, databases: { neon: {} } },
					},
				},
				{ root: ROOT, host },
			),
		).rejects.toThrow(/declared resources are needed/u);
	});

	it("reads a default connection by provider name alone", async () => {
		const host = await workspace();
		await writeConnection(host, {
			id: "neon",
			provider: "neon",
			status: "verified",
			createdAt: "t",
			credential: { type: "api-key", value: "default-key" },
		});
		const neon = (await materializeProvider(
			{ neon: { connection: "neon" } },
			{ root: ROOT, host, where: "database Shop" },
		)) as Provider;
		expect(neon.requiredSecrets?.(shape)).toEqual(["connection:neon"]);
	});

	it("round-trips through the local host's config records", async () => {
		const root = mkdtempSync(join(tmpdir(), "telos-doc-"));
		const host = localHost(root);
		expect(await host.records.getConfig("shop")).toBeUndefined();
		const document: ConfigDocument = {
			version: 5,
			environments: { local: { provider: { local: {} } } },
		};
		expect(
			await host.records.putConfigIfUnchanged("shop", document, undefined),
		).toBe(true);
		expect(await host.records.getConfig("shop")).toEqual(document);
		expect(
			await host.records.putConfigIfUnchanged("shop", document, undefined),
		).toBe(false);
		writeFileSync(join(root, "unused.txt"), "");
	});
});
