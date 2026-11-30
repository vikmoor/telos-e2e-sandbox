import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type DeploymentReceipt,
	decodePreviewRecord,
	defineTelosConfig,
	type PreviewRecord,
	type Provider,
	previewDomain,
	previewUrl,
	type Target,
	type TelosConfig,
	ttlHours,
	validateConfigDocument,
	writeConnection,
} from "telos/platform";
import { putStoredReceipt, withFixtures } from "telos/platform/fixtures";
import { describe, expect, it } from "vitest";
import {
	configTarget,
	deployStage,
	destroyStage,
	findStageSecret,
	localHost as hostAt,
	previewContext,
	previewRecord,
	previewStatuses,
	provisionResource,
	pulumiInstalled,
	type ResourceRunner,
	readStageSecret,
	reapExpired,
	removalRoute,
	resolveScope,
	scopeFor,
	stageConfig,
	stageTarget,
	updatePreview,
} from "./index.ts";

/** The local host, with the writes tests set records up with. */
const localHost = (root: string) => withFixtures(hostAt(root));

const provider = (name: string): Provider => ({
	name,
	supports: ["database", "runtime", "webApp"],
	realize: () => ({}),
});

const dev = {
	provider: provider("aws"),
	resources: { databases: { Shop: provider("neon") } },
};
const config: TelosConfig = defineTelosConfig({
	environments: {
		local: { provider: provider("local") },
		dev: { ...dev, previews: { ttl: "2d" } },
	},
});
const devEntry = config.environments.dev as typeof dev;
const previewSettings = {
	base: "dev",
	ttlHours: 48,
	prefix: "pr-",
	data: "fork",
} as const;

const receipt = (
	stage: string,
	deployedAt: string,
	extra: Partial<Omit<DeploymentReceipt, "databases">> = {},
): DeploymentReceipt & DeploymentReceipt => ({
	version: 1,
	application: "shop",
	stage,
	target: { kind: "environment", name: stage },
	provider: "aws",
	deployedAt,
	catalogFingerprint: "cat",
	runtimes: [],
	databases: [],
	webApps: [],
	...extra,
});

describe("ttlHours", () => {
	it("reads hours and days", () => {
		expect(ttlHours("36h")).toBe(36);
		expect(ttlHours("7d")).toBe(168);
	});

	it("rejects anything else", () => {
		for (const bad of ["", "7", "1w", "0d", "-1h", "1.5d"])
			expect(() => ttlHours(bad)).toThrow(/TTL/u);
	});
});

describe("defineTelosConfig previews", () => {
	it("requires the base stage to be declared", () => {
		expect(() =>
			defineTelosConfig({ environments: { dev }, previews: { from: "prod" } }),
		).toThrow(/previews.from names environment "prod"/u);
	});

	it("keeps declared stages and the preview prefix apart", () => {
		expect(() =>
			defineTelosConfig({
				environments: { dev, "pr-old": dev },
				previews: { from: "dev" },
			}),
		).toThrow(/starts with the preview prefix/u);
		expect(() =>
			defineTelosConfig({
				environments: { dev },
				previews: { from: "dev", prefix: "PR_" },
			}),
		).toThrow(/kebab-case/u);
		expect(() =>
			defineTelosConfig({
				environments: {
					dev: { provider: provider("aws"), databases: provider("neon") },
				},
			} as never),
		).toThrow(/"databases" is no longer set per kind/u);
	});
});

describe("a pull request preview's name is never an environment's", () => {
	it("is refused by both configuration validators, previews enabled or not", () => {
		expect(() =>
			defineTelosConfig({ environments: { dev, "pr-7": dev } }),
		).toThrow(/"pr-7": names of the form pr-<number> are reserved/u);
		expect(
			validateConfigDocument({
				version: 5,
				environments: { "pr-7": { provider: { aws: {} } } },
			}),
		).toContain(
			'"pr-7": names of the form pr-<number> are reserved for pull request previews.',
		);
		expect(
			validateConfigDocument({
				version: 5,
				environments: { "pr-staging": { provider: { aws: {} } } },
			}),
		).toEqual([]);
	});
});

const dev_: Target = { kind: "environment", name: "dev" };
const pr = (name: string, environment = "dev"): Target => ({
	kind: "preview",
	name,
	environment,
});

describe("stage scopes", () => {
	it("returns declared stages as themselves", () => {
		expect(configTarget(config, "dev")).toEqual({
			kind: "environment",
			name: "dev",
		});
		expect(scopeFor(config, configTarget(config, "dev"))).toEqual({
			target: { kind: "environment", name: "dev" },
			entry: devEntry,
		});
	});

	it("derives a preview from the base stage with its TTL", () => {
		expect(configTarget(config, "pr-42")).toEqual(pr("pr-42"));
		const scope = scopeFor(config, pr("pr-42"));
		expect(scope.previewSettings).toEqual(previewSettings);
		expect(scope.entry).toMatchObject({
			provider: dev.provider,
			resources: dev.resources,
		});
		// A preview takes its base's entry without the settings only an environment has.
		expect(scope.entry.previews).toBeUndefined();
		expect(stageConfig(config, "pr-42")).toEqual(scope.entry);
	});

	it("ignores names that are not previews", () => {
		for (const name of ["prod", "pr-", "pr-Bad"])
			expect(configTarget(config, name)).toEqual({
				kind: "environment",
				name,
			});
		expect(() => stageConfig(config, "prod")).toThrow(
			/No environment "prod". Declared: local, dev. Previews: pr-<name> of dev, or telos preview create <name> --from <environment>./u,
		);
	});

	it("does nothing without a preview policy", () => {
		const bare = defineTelosConfig({ environments: { dev } });
		expect(configTarget(bare, "pr-42").kind).toBe("environment");
		expect(() => stageConfig(bare, "pr-42")).toThrow(
			/No environment "pr-42"\./u,
		);
	});

	it("folds the legacy application-level policy into the base stage", () => {
		const legacy = defineTelosConfig({
			stages: { dev },
			previews: {
				from: "dev",
				ttl: "1d",
				url: "https://{stage}.p.example.com",
			},
		});
		expect("previews" in legacy).toBe(false);
		expect(legacy.environments.dev?.previews).toEqual({
			ttl: "1d",
			url: "https://{stage}.p.example.com",
		});
		expect(
			scopeFor(legacy, configTarget(legacy, "pr-1")).previewSettings?.ttlHours,
		).toBe(24);
	});

	it("resolves a named preview only with its base, and refuses an ambiguous prefix", () => {
		expect(configTarget(config, "demo").kind).toBe("environment");
		expect(configTarget(config, "demo", "dev")).toEqual(pr("demo"));
		expect(scopeFor(config, pr("demo")).previewSettings).toEqual(
			previewSettings,
		);
		expect(() => scopeFor(config, pr("demo", "local"))).toThrow(
			/"local" has no previews enabled/u,
		);
		const two = defineTelosConfig({
			environments: {
				dev: { ...dev, previews: {} },
				prod: { ...dev, previews: { data: "fresh" }, branch: "main" },
			},
		});
		expect(() => configTarget(two, "pr-3")).toThrow(
			/could be a preview of dev or prod; say which with --from/u,
		);
		expect(
			scopeFor(two, configTarget(two, "pr-3", "prod")).previewSettings,
		).toEqual({
			base: "prod",
			ttlHours: 168,
			prefix: "pr-",
			data: "fresh",
		});
	});

	it("says whether a stage is an environment or a preview of which base", async () => {
		const host = localHost(mkdtempSync(join(tmpdir(), "telos-target-")));
		await host.records.putPreview("shop", {
			...record("demo", "2026-09-01T00:00:00.000Z", "2026-09-03T00:00:00.000Z"),
			environment: "dev",
			resources: [],
		});
		expect(await stageTarget(config, host, "shop", "dev")).toEqual({
			kind: "environment",
			name: "dev",
		});
		// Its record names the base, where the prefix rule would not.
		expect(await stageTarget(config, host, "shop", "demo")).toEqual(pr("demo"));
		expect(await stageTarget(config, host, "shop", "pr-42")).toEqual(
			pr("pr-42"),
		);
		expect(await stageTarget(config, host, "shop", "other", "dev")).toEqual(
			pr("other"),
		);
		expect(await stageTarget(config, host, "shop", "prod")).toEqual({
			kind: "environment",
			name: "prod",
		});
		// With no environments in code, the host's document declares them.
		await host.records.putConfig("shop", {
			version: 5,
			environments: { demo: { provider: { aws: {} } } },
		});
		expect(
			await stageTarget({ environments: {} }, host, "shop", "demo"),
		).toEqual({ kind: "environment", name: "demo" });
	});

	it("scopes a named preview with its own lifetime", async () => {
		const host = localHost(mkdtempSync(join(tmpdir(), "telos-target-")));
		const scope = await resolveScope(config, host, "shop", "demo", "dev", {
			ttl: "30d",
		});
		expect(scope.target).toEqual(pr("demo"));
		expect(scope.entry).toMatchObject({
			provider: dev.provider,
			resources: dev.resources,
		});
		expect(scope.previewSettings).toEqual({
			...previewSettings,
			ttlHours: 720,
		});
	});

	it("rejects two environments tracking one branch, and on-push without a branch", () => {
		expect(() =>
			defineTelosConfig({
				environments: {
					dev: { ...dev, branch: "main" },
					prod: { ...dev, branch: "main" },
				},
			}),
		).toThrow(/One environment per branch/u);
		expect(() =>
			defineTelosConfig({
				environments: { dev: { ...dev, deploy: "on-push" } },
			}),
		).toThrow(/needs a branch/u);
	});
});

describe("previewRecord", () => {
	it("exists before its first deploy, expiring its TTL after it was made, with nothing decided yet", () => {
		expect(
			previewRecord(previewSettings, "pr-7", "2026-09-20T10:00:00.000Z"),
		).toEqual({
			name: "pr-7",
			environment: "dev",
			origin: "manual",
			createdAt: "2026-09-20T10:00:00.000Z",
			expiresAt: "2026-09-22T10:00:00.000Z",
			// Written, not left out: only a record from before previews kept decisions lacks them.
			resources: [],
		});
	});

	it("expires the TTL after the deploy and keeps what an earlier deploy recorded", () => {
		expect(
			previewRecord(previewSettings, "pr-7", "2026-09-20T10:00:00.000Z", {
				deployed: true,
			}),
		).toEqual({
			name: "pr-7",
			environment: "dev",
			origin: "manual",
			createdAt: "2026-09-20T10:00:00.000Z",
			deployedAt: "2026-09-20T10:00:00.000Z",
			expiresAt: "2026-09-22T10:00:00.000Z",
			resources: [],
		});
		const first = previewRecord(
			previewSettings,
			"pr-7",
			"2026-09-20T10:00:00.000Z",
			{
				origin: "pr",
				number: 7,
				sha: "abc",
				deployed: true,
			},
		);
		expect(first).toMatchObject({ origin: "pr", number: 7, sha: "abc" });
		expect(
			previewRecord(
				previewSettings,
				"pr-7",
				"2026-09-21T10:00:00.000Z",
				{ sha: "def", deployed: true },
				first,
			),
		).toEqual({
			name: "pr-7",
			environment: "dev",
			origin: "pr",
			number: 7,
			sha: "def",
			createdAt: "2026-09-20T10:00:00.000Z",
			deployedAt: "2026-09-21T10:00:00.000Z",
			expiresAt: "2026-09-23T10:00:00.000Z",
			resources: [],
		});
	});

	it("records the source it was made from, keeps it, and refuses a deploy of another", () => {
		const shop = { repository: "acme/shop", directory: "examples/shop" };
		const first = previewRecord(
			previewSettings,
			"pr-7",
			"2026-09-20T10:00:00.000Z",
			{
				origin: "pr",
				number: 7,
				source: shop,
			},
		);
		expect(first.source).toEqual(shop);
		// A later deploy that names none (the CLI's) keeps it; the same source again is accepted.
		expect(
			previewRecord(
				previewSettings,
				"pr-7",
				"2026-09-21T10:00:00.000Z",
				{},
				first,
			).source,
		).toEqual(shop);
		expect(
			previewRecord(
				previewSettings,
				"pr-7",
				"2026-09-21T10:00:00.000Z",
				{ source: { repository: "Acme/Shop", directory: "examples/shop/" } },
				first,
			).source,
		).toEqual(shop);
		expect(() =>
			previewRecord(
				previewSettings,
				"pr-7",
				"2026-09-21T10:00:00.000Z",
				{ source: { repository: "acme/shop", directory: "." } },
				first,
			),
		).toThrow(
			/was made from acme\/shop \(examples\/shop\), so nothing from acme\/shop deploys to it/u,
		);
		// A record from before previews kept their source gains the one a console deploy names.
		const { source: _source, ...older } = first;
		expect(
			previewRecord(
				previewSettings,
				"pr-7",
				"2026-09-21T10:00:00.000Z",
				{ source: shop },
				older,
			).source,
		).toEqual(shop);
	});
});

const record = (
	name: string,
	deployedAt: string,
	expiresAt: string,
	extra: Partial<PreviewRecord> = {},
): PreviewRecord =>
	decodePreviewRecord({
		name,
		environment: "dev",
		origin: "pr",
		number: 1,
		createdAt: deployedAt,
		deployedAt,
		expiresAt,
		resources: [],
		...extra,
	});

describe("previewStatuses", () => {
	const now = new Date("2026-09-23T00:00:00.000Z");

	it("keeps only previews, marks the expired ones, and orders by expiry", () => {
		const statuses = previewStatuses(
			[
				receipt("dev", "2026-01-01T00:00:00.000Z"),
				receipt("pr-2", "2026-09-22T00:00:00.000Z"),
				receipt("pr-1", "2026-09-01T00:00:00.000Z"),
			],
			[
				record("pr-2", "2026-09-22T00:00:00.000Z", "2026-09-24T00:00:00.000Z"),
				record("pr-1", "2026-09-01T00:00:00.000Z", "2026-09-03T00:00:00.000Z"),
			],
			now,
		);
		expect(
			statuses.map((status) => [status.receipt?.stage, status.expired]),
		).toEqual([
			["pr-1", true],
			["pr-2", false],
		]);
	});

	it("lists a preview whose first deploy has not succeeded, without a receipt", () => {
		const [pending] = previewStatuses(
			[],
			[
				{
					name: "pr-3",
					environment: "dev",
					origin: "pr",
					number: 3,
					createdAt: "2026-09-20T00:00:00.000Z",
					expiresAt: "2026-09-22T00:00:00.000Z",
					resources: [],
				},
			],
			now,
		);
		expect(pending).toMatchObject({
			preview: { name: "pr-3" },
			expired: true,
		});
		expect(pending?.receipt).toBeUndefined();
	});
});

describe("readStageSecret", () => {
	it("reads a preview's own value first, then the base stage's", async () => {
		const root = mkdtempSync(join(tmpdir(), "telos-preview-"));
		const host = localHost(root);
		await host.secrets.set("shop", "dev", "NeonApiKey", "base");
		await host.secrets.set("shop", "dev", "Hook", "base-hook");
		await host.secrets.set("shop", "pr-4", "Hook", "own-hook");
		expect(await readStageSecret(host, "shop", pr("pr-4"), "NeonApiKey")).toBe(
			"base",
		);
		expect(await readStageSecret(host, "shop", pr("pr-4"), "Hook")).toBe(
			"own-hook",
		);
		expect(
			await readStageSecret(host, "shop", pr("pr-4"), "Missing"),
		).toBeUndefined();
		expect(
			await readStageSecret(
				host,
				"shop",
				{ kind: "environment", name: "prod" },
				"NeonApiKey",
			),
		).toBeUndefined();
		await host.secrets.unset("shop", "pr-4", "Hook");
		expect(await host.secrets.list("shop", "pr-4")).toEqual([]);
		expect(existsSync(join(root, ".telos", "secrets", "pr-4.json"))).toBe(
			false,
		);
	});

	it("keeps preview records beside receipts on the local host", async () => {
		const root = mkdtempSync(join(tmpdir(), "telos-preview-"));
		const host = localHost(root);
		expect(await host.records.listPreviews("shop")).toEqual([]);
		const preview = record(
			"pr-1",
			"2026-09-01T00:00:00.000Z",
			"2026-09-03T00:00:00.000Z",
		);
		await host.records.putPreview("shop", preview);
		expect(await host.records.getPreview("shop", "pr-1")).toEqual(preview);
		expect(await host.records.listPreviews("shop")).toEqual([preview]);
		await host.records.deletePreview("shop", "pr-1");
		expect(await host.records.getPreview("shop", "pr-1")).toBeUndefined();
	});

	it("lists receipts on the local host by project", async () => {
		const root = mkdtempSync(join(tmpdir(), "telos-preview-"));
		const host = localHost(root);
		expect(await host.records.listReceipts("shop")).toEqual([]);
		await putStoredReceipt(
			host.records,
			"shop",
			receipt("pr-1", "2026-09-01T00:00:00.000Z"),
		);
		await putStoredReceipt(
			host.records,
			"shop",
			receipt("dev", "2026-09-01T00:00:00.000Z"),
		);
		await putStoredReceipt(
			host.records,
			"other",
			receipt("dev", "2026-09-01T00:00:00.000Z"),
		);
		expect(
			(await host.records.listReceipts("shop")).map((entry) => entry.stage),
		).toEqual(["dev", "pr-1"]);
	});
});

describe("reapExpired", () => {
	const now = new Date("2026-09-23T00:00:00.000Z");
	const expired = async (host: ReturnType<typeof localHost>, stage: string) => {
		await putStoredReceipt(
			host.records,
			"shop",
			receipt(stage, "2026-09-01T00:00:00.000Z"),
		);
		await host.records.putPreview(
			"shop",
			record(stage, "2026-09-01T00:00:00.000Z", "2026-09-03T00:00:00.000Z"),
		);
	};

	async function seeded() {
		const root = mkdtempSync(join(tmpdir(), "telos-reap-"));
		const host = localHost(root);
		await expired(host, "pr-1");
		await expired(host, "pr-2");
		await expired(host, "pr-3");
		await putStoredReceipt(
			host.records,
			"shop",
			receipt("pr-4", "2026-09-22T00:00:00.000Z"),
		);
		await host.records.putPreview(
			"shop",
			record("pr-4", "2026-09-22T00:00:00.000Z", "2026-09-24T00:00:00.000Z"),
		);
		return { root, host };
	}

	it("dry-run names the expired ones and destroys nothing", async () => {
		const { host } = await seeded();
		const destroyed: string[] = [];
		const results = await reapExpired({
			host,
			application: "shop",
			now,
			dryRun: true,
			destroy: async (stage) => {
				destroyed.push(stage);
			},
		});
		expect(results.map((r) => [r.stage, r.outcome])).toEqual([
			["pr-1", "would-destroy"],
			["pr-2", "would-destroy"],
			["pr-3", "would-destroy"],
		]);
		expect(destroyed).toEqual([]);
	});

	it("re-reads each receipt, skips renewed or vanished previews, and records failures", async () => {
		const { host } = await seeded();
		// Between listing and destroying: pr-1 was redeployed, pr-2 was destroyed by hand.
		const racy: typeof host = {
			...host,
			records: {
				...host.records,
				listReceipts: async (project) => {
					const listed = await host.records.listReceipts(project);
					await putStoredReceipt(
						host.records,
						"shop",
						receipt("pr-1", "2026-09-22T12:00:00.000Z"),
					);
					await host.records.putPreview(
						"shop",
						record(
							"pr-1",
							"2026-09-22T12:00:00.000Z",
							"2026-09-24T12:00:00.000Z",
						),
					);
					await host.records.deleteReceipt("shop", "pr-2");
					await host.records.deletePreview("shop", "pr-2");
					return listed;
				},
			},
		};
		const destroyed: string[] = [];
		const results = await reapExpired({
			host: racy,
			application: "shop",
			now,
			destroy: async (stage) => {
				if (stage === "pr-3") throw new Error("neon: project busy");
				destroyed.push(stage);
				await host.records.deleteReceipt("shop", stage);
				await host.records.deletePreview("shop", stage);
			},
		});
		expect(results).toEqual([
			{
				stage: "pr-1",
				outcome: "skipped",
				detail: "renewed, now expires 2026-09-24T12:00:00.000Z",
			},
			{ stage: "pr-2", outcome: "skipped", detail: "already gone" },
			{
				stage: "pr-3",
				outcome: "failed",
				detail: "neon: project busy (attempt 1)",
			},
		]);
		expect(destroyed).toEqual([]);
		expect(await host.records.getPreview("shop", "pr-3")).toEqual({
			...record("pr-3", "2026-09-01T00:00:00.000Z", "2026-09-03T00:00:00.000Z"),
			cleanup: {
				attempts: 1,
				failedAt: now.toISOString(),
				error: "neon: project busy",
			},
		});

		// The next run retries and counts the attempt; a success clears everything.
		const again = await reapExpired({
			host,
			application: "shop",
			now,
			destroy: async (stage) => {
				if (stage === "pr-3") throw new Error("still busy");
			},
		});
		expect(again.find((r) => r.stage === "pr-3")?.detail).toBe(
			"still busy (attempt 2)",
		);
		const third = await reapExpired({
			host,
			application: "shop",
			now,
			destroy: async (stage) => {
				await host.records.deleteReceipt("shop", stage);
				await host.records.deletePreview("shop", stage);
			},
		});
		expect(third.find((r) => r.stage === "pr-3")?.outcome).toBe("destroyed");
		expect(await host.records.getReceipt("shop", "pr-3")).toBeUndefined();
		expect(await host.records.getPreview("shop", "pr-3")).toBeUndefined();
		expect(await host.records.getReceipt("shop", "pr-4")).toBeDefined();
	});
});

describe("shared ingress", () => {
	it("validates and expands the URL pattern", () => {
		expect(previewDomain("https://{stage}.preview.shop.example.com")).toBe(
			"preview.shop.example.com",
		);
		expect(previewUrl("https://{stage}.preview.shop.example.com", "pr-4")).toBe(
			"https://pr-4.preview.shop.example.com",
		);
		for (const bad of [
			"http://{stage}.example.com",
			"https://app-{stage}.example.com",
			"https://{stage}.example.com/path",
			"https://example.com",
			"https://{stage}.localhost",
		])
			expect(() => previewDomain(bad)).toThrow(/previews.url/u);
		expect(() =>
			defineTelosConfig({
				environments: { dev },
				previews: { from: "dev", url: "https://x.example.com" },
			}),
		).toThrow(/previews.url/u);
	});

	it("tells the base stage to host it and previews to attach with the base receipt", async () => {
		const root = mkdtempSync(join(tmpdir(), "telos-ingress-"));
		const host = localHost(root);
		const shared = defineTelosConfig({
			environments: { dev },
			previews: { from: "dev", url: "https://{stage}.preview.example.com" },
		});
		const scope = (stage: string) =>
			scopeFor(shared, configTarget(shared, stage));
		expect(
			await previewContext(config, host, "shop", scopeFor(config, dev_)),
		).toEqual({
			base: "dev",
			prefix: "pr-",
			role: "base",
		});
		expect(await previewContext(shared, host, "shop", scope("dev"))).toEqual({
			url: "https://{stage}.preview.example.com",
			base: "dev",
			prefix: "pr-",
			role: "base",
		});
		expect(await previewContext(shared, host, "shop", scope("pr-1"))).toEqual({
			url: "https://{stage}.preview.example.com",
			base: "dev",
			prefix: "pr-",
			role: "preview",
		});
		const base = receipt("dev", "2026-09-01T00:00:00.000Z", {
			details: { "aws.previewAssetsBucket": "b" },
		});
		await putStoredReceipt(host.records, "shop", base);
		expect(
			(await previewContext(shared, host, "shop", scope("pr-1")))?.baseReceipt,
		).toEqual(base);
		expect(
			await previewContext(shared, host, "shop", {
				target: { kind: "environment", name: "prod" },
				entry: dev as never,
			}),
		).toBeUndefined();
	});
});

describe("findStageSecret", () => {
	it("reads the stage, then the preview's base, then the workspace's connections, then shared secrets", async () => {
		const root = mkdtempSync(join(tmpdir(), "telos-shared-"));
		const host = localHost(root);
		await writeConnection(host, {
			id: "neon",
			provider: "neon",
			status: "verified",
			createdAt: "t",
			credential: { type: "api-key", value: "shared-key" },
		});
		await host.secrets.set(
			"telos-console",
			"connections",
			"CloudflareApiToken",
			"shared-token",
		);
		await host.secrets.set("shop", "dev", "NeonApiKey", "dev-key");
		expect(
			await findStageSecret(
				host,
				"shop",
				{ kind: "environment", name: "dev" },
				"NeonApiKey",
			),
		).toEqual({ value: "dev-key", source: "stage" });
		expect(
			await findStageSecret(host, "shop", pr("pr-1"), "NeonApiKey"),
		).toEqual({ value: "dev-key", source: "base" });
		expect(
			await findStageSecret(host, "shop", pr("pr-1"), "CloudflareApiToken"),
		).toEqual({ value: "shared-token", source: "shared" });
		expect(
			await findStageSecret(
				host,
				"other",
				{ kind: "environment", name: "prod" },
				"NeonApiKey",
			),
		).toEqual({ value: "shared-key", source: "connection" });
		expect(
			await findStageSecret(
				host,
				"other",
				{ kind: "environment", name: "prod" },
				"Missing",
			),
		).toBeUndefined();
		expect(
			await readStageSecret(
				host,
				"other",
				{ kind: "environment", name: "prod" },
				"NeonApiKey",
			),
		).toBe("shared-key");
	});

	it("reads a provider key by reference only from the workspace", async () => {
		const root = mkdtempSync(join(tmpdir(), "telos-shared-"));
		const host = localHost(root);
		await writeConnection(host, {
			id: "neon:work",
			provider: "neon",
			name: "work",
			status: "verified",
			createdAt: "t",
			credential: { type: "api-key", value: "workspace-key" },
		});
		expect(
			await findStageSecret(
				host,
				"shop",
				{ kind: "environment", name: "dev" },
				"connection:neon:work",
			),
		).toEqual({ value: "workspace-key", source: "connection" });
		// A key an earlier console kept for one environment, as the migration leaves it.
		await host.secrets.set(
			"shop",
			"dev",
			"connection:neon:work",
			JSON.stringify({
				id: "neon:work",
				provider: "neon",
				name: "work",
				scope: { project: "shop", environment: "dev" },
				status: "verified",
				createdAt: "t",
				credential: { type: "api-key", value: "dev-key" },
			}),
		);
		expect(
			await findStageSecret(host, "shop", pr("pr-1"), "connection:neon:work"),
		).toEqual({ value: "workspace-key", source: "connection" });
		expect(
			await findStageSecret(
				host,
				"shop",
				{ kind: "environment", name: "dev" },
				"connection:neon:other",
			),
		).toBeUndefined();
		// A connection's record is never read as an ordinary secret of the environment.
		expect(await host.secrets.list("shop", "dev")).toEqual([
			"connection:neon:work",
		]);
	});
});

describe("project-shared secrets", () => {
	it("are read after the environment's and its base's, before the workspace's", async () => {
		const { mkdtempSync, rmSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const { PROJECT_SECRETS_STAGE } = await import("telos/platform");
		const { findStageSecret, SHARED_SECRETS, localHost } = await import(
			"./index.ts"
		);
		const root = mkdtempSync(join(tmpdir(), "telos-secrets-"));
		try {
			const host = localHost(root);
			const read = (name: string) =>
				findStageSecret(
					host,
					"shop",
					{ kind: "environment", name: "prod" },
					name,
				);
			await host.secrets.set(
				SHARED_SECRETS.project,
				SHARED_SECRETS.stage,
				"Hook",
				"workspace",
			);
			expect(await read("Hook")).toEqual({
				value: "workspace",
				source: "shared",
			});
			await host.secrets.set("shop", PROJECT_SECRETS_STAGE, "Hook", "project");
			expect(await read("Hook")).toEqual({
				value: "project",
				source: "project",
			});
			await host.secrets.set("shop", "prod", "Hook", "own");
			expect(await read("Hook")).toEqual({ value: "own", source: "stage" });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe.skipIf(!pulumiInstalled())(
	"a preview whose first deploy failed",
	() => {
		it("exists before its resources, is listed, expires, and is removed with them", async () => {
			const root = mkdtempSync(join(tmpdir(), "telos-first-deploy-"));
			mkdirSync(join(root, ".telos", "gen"), { recursive: true });
			writeFileSync(
				join(root, ".telos", "gen", "manifest.json"),
				JSON.stringify({ app: { name: "shop" } }),
			);
			const host = localHost(root);
			const aws: Provider = {
				name: "aws",
				supports: ["database", "runtime", "webApp"],
				realize: () => ({}),
			};
			const neon: Provider = { name: "neon", supports: ["database"] };
			const settings: TelosConfig = {
				environments: { dev: { provider: aws, previews: { ttl: "1d" } } },
			};
			const made: string[] = [];
			const removed: string[] = [];
			const runner: ResourceRunner = {
				up: async (run) => {
					made.push(`${run.instance.owner.name}.${run.instance.name}`);
					return {
						access: { url: `postgres://h/${run.instance.owner.name}` },
						details: {},
					};
				},
				destroy: async (run) => {
					removed.push(`${run.instance.owner.name}.${run.instance.name}`);
				},
			};
			const spec = { neon: {} };
			await provisionResource({
				root,
				host,
				project: "shop",
				target: dev_,
				kind: "database",
				name: "Shop",
				spec,
				provider: neon,
				readSecret: async () => undefined,
				runner,
			});
			const catalog = {
				application: "shop",
				fingerprint: "fp",
				routes: [],
				secrets: [],
			} as never;
			const build = {
				version: 1,
				application: "shop",
				catalogFingerprint: "fp",
				runtimes: [
					{ name: "application", modules: [], entry: "x.js", sha256: "0" },
				],
				// Shop is forked for the preview; dev holds no Reports, so the deploy stops after that.
				databases: [
					{ name: "Shop", migrations: "m" },
					{ name: "Reports", migrations: "m" },
				],
				webApps: [],
			} as const;
			await expect(
				deployStage({
					root,
					stage: "pr-3",
					from: "dev",
					catalog,
					build,
					buildDirectory: root,
					config: settings,
					origin: "pr",
					number: 3,
					runner,
					materialize: async () => neon,
				}),
			).rejects.toThrow(/create them in dev/u);
			expect(made).toEqual(["dev.Shop", "pr-3.Shop"]);
			expect(await host.records.getReceipt("shop", "pr-3")).toBeUndefined();
			const record = await host.records.getPreview("shop", "pr-3");
			expect(record).toMatchObject({
				name: "pr-3",
				environment: "dev",
				origin: "pr",
				number: 3,
			});
			expect(record?.deployedAt).toBeUndefined();
			// What it does for Shop was decided once and kept; Reports, with nothing in dev, is undecided.
			expect(record?.resources).toEqual([
				{ kind: "database", name: "Shop", use: "own", data: "fork" },
			]);
			// It is a preview, not an environment of its name, and holds its fork.
			expect(await stageTarget(settings, host, "shop", "pr-3")).toEqual(
				pr("pr-3"),
			);
			expect(
				(await host.records.listResources("shop")).map(
					(instance) => instance.owner,
				),
			).toEqual([dev_, pr("pr-3")]);
			const later = new Date(
				new Date(record?.createdAt ?? "").getTime() + 2 * 24 * 3600 * 1000,
			);
			const [listed] = previewStatuses([], [record as PreviewRecord], later);
			expect(listed).toMatchObject({
				preview: { name: "pr-3" },
				expired: true,
			});
			const results = await reapExpired({
				host,
				application: "shop",
				now: later,
				destroy: (stage) =>
					destroyStage({
						root,
						stage,
						config: settings,
						runner,
						materialize: async () => neon,
					}),
			});
			expect(results).toEqual([
				{ stage: "pr-3", outcome: "destroyed", detail: "" },
			]);
			expect(removed).toEqual(["pr-3.Shop"]);
			expect(await host.records.getPreview("shop", "pr-3")).toBeUndefined();
			expect(
				(await host.records.listResources("shop")).map(
					(instance) => instance.owner,
				),
			).toEqual([dev_]);
		}, 120_000);
	},
);

describe("a preview's base is fixed for its lifetime", () => {
	const settings = (): TelosConfig => {
		const aws: Provider = {
			name: "aws",
			supports: ["database", "runtime", "webApp"],
			realize: () => ({}),
		};
		return {
			environments: {
				dev: { provider: aws, previews: { ttl: "1d" } },
				prod: { provider: aws, previews: { ttl: "1d" }, branch: "main" },
			},
		};
	};
	const workspace = () => {
		const root = mkdtempSync(join(tmpdir(), "telos-base-"));
		mkdirSync(join(root, ".telos", "gen"), { recursive: true });
		writeFileSync(
			join(root, ".telos", "gen", "manifest.json"),
			JSON.stringify({ app: { name: "shop" } }),
		);
		return { root, host: localHost(root) };
	};
	const catalog = {
		application: "shop",
		fingerprint: "fp",
		routes: [],
		secrets: [],
	} as never;
	const build = {
		version: 1,
		application: "shop",
		catalogFingerprint: "fp",
		runtimes: [
			{ name: "application", modules: [], entry: "x.js", sha256: "0" },
		],
		databases: [{ name: "Shop", migrations: "m" }],
		webApps: [],
	} as const;
	const existing: PreviewRecord = {
		name: "pr-3",
		environment: "dev",
		origin: "pr",
		number: 3,
		createdAt: "2026-09-20T10:00:00.000Z",
		expiresAt: "2099-01-01T00:00:00.000Z",
		resources: [],
	};

	it("refuses a deploy naming another base before anything changes", async () => {
		const { root, host } = workspace();
		await host.records.putPreview("shop", existing);
		const config = settings();
		await expect(
			stageTarget(config, host, "shop", "pr-3", "prod"),
		).rejects.toThrow(
			/Preview pr-3 belongs to environment dev, not prod: a preview's base cannot change. Remove it first/u,
		);
		await expect(
			deployStage({
				root,
				stage: "pr-3",
				from: "prod",
				catalog,
				build,
				buildDirectory: root,
				config,
				origin: "pr",
				number: 3,
			}),
		).rejects.toThrow(/belongs to environment dev, not prod/u);
		// Nothing was written: the record keeps its base, and nothing was made.
		expect(await host.records.getPreview("shop", "pr-3")).toEqual(existing);
		expect(await host.records.listResources("shop")).toEqual([]);
		// Its own base still resolves.
		expect(await stageTarget(config, host, "shop", "pr-3", "dev")).toEqual(
			pr("pr-3"),
		);
	});

	it("never rewrites the base of an existing record", () => {
		expect(() =>
			previewRecord(
				{ ...previewSettings, base: "prod" },
				"pr-3",
				"2026-09-21T10:00:00.000Z",
				{ deployed: true },
				existing,
			),
		).toThrow(/belongs to environment dev, not prod/u);
	});

	it("refuses to deploy a preview whose instances were made for another base", async () => {
		const { root, host } = workspace();
		await host.records.putPreview("shop", existing);
		await host.records.putResource("shop", {
			kind: "database",
			name: "Shop",
			owner: { kind: "preview", name: "pr-3", environment: "prod" },
			provider: { neon: {} },
			status: "ready",
			generation: "g1",
			createdAt: existing.createdAt,
			updatedAt: existing.createdAt,
		});
		await expect(
			deployStage({
				root,
				stage: "pr-3",
				from: "dev",
				catalog,
				build,
				buildDirectory: root,
				config: settings(),
			}),
		).rejects.toThrow(
			/recorded as a preview of dev, but database Shop \(made for preview pr-3 of prod\) belongs to prod. It is blocked for repair/u,
		);
		expect(await host.records.getPreview("shop", "pr-3")).toEqual(existing);
	});

	it.skipIf(!pulumiInstalled())(
		"removes a preview blocked for repair with everything filed under it",
		async () => {
			const { root, host } = workspace();
			await host.records.putPreview("shop", existing);
			await host.records.putResource("shop", {
				kind: "database",
				name: "Shop",
				owner: { kind: "preview", name: "pr-3", environment: "prod" },
				provider: { neon: {} },
				status: "ready",
				generation: "g1",
				createdAt: existing.createdAt,
				updatedAt: existing.createdAt,
			});
			const removed: string[] = [];
			const runner: ResourceRunner = {
				up: async () => {
					throw new Error("nothing is made");
				},
				destroy: async (run) => {
					removed.push(
						`${run.instance.owner.name}.${run.instance.name} of ${(run.instance.owner as { environment: string }).environment}`,
					);
				},
			};
			await destroyStage({
				root,
				stage: "pr-3",
				config: settings(),
				runner,
				materialize: async () => ({ name: "neon", supports: ["database"] }),
			});
			expect(removed).toEqual(["pr-3.Shop of prod"]);
			expect(await host.records.getPreview("shop", "pr-3")).toBeUndefined();
			expect(await host.records.listResources("shop")).toEqual([]);
		},
		120_000,
	);
});

describe("a preview's record is written only over the record read", () => {
	const aws: Provider = {
		name: "aws",
		supports: ["database", "runtime", "webApp"],
		realize: () => ({}),
	};
	const settings = (host: ReturnType<typeof localHost>): TelosConfig => ({
		host,
		environments: {
			dev: { provider: aws, previews: { ttl: "1d" } },
			prod: { provider: aws, previews: { ttl: "1d" }, branch: "main" },
		},
	});
	const workspace = () => {
		const root = mkdtempSync(join(tmpdir(), "telos-race-"));
		mkdirSync(join(root, ".telos", "gen"), { recursive: true });
		writeFileSync(
			join(root, ".telos", "gen", "manifest.json"),
			JSON.stringify({ app: { name: "shop" } }),
		);
		return { root, host: localHost(root) };
	};
	const catalog = {
		application: "shop",
		fingerprint: "fp",
		routes: [],
		secrets: [],
	} as never;
	const build = {
		version: 1,
		application: "shop",
		catalogFingerprint: "fp",
		runtimes: [
			{ name: "application", modules: [], entry: "x.js", sha256: "0" },
		],
		databases: [],
		webApps: [],
	} as const;
	const prodRecord: PreviewRecord = {
		name: "pr-5",
		environment: "prod",
		origin: "pr",
		number: 5,
		createdAt: "2026-09-20T10:00:00.000Z",
		expiresAt: "2099-01-01T00:00:00.000Z",
		resources: [],
	};

	it("lets one of two first deploys with different bases create it, and refuses the other before anything changes", async () => {
		const { root, host } = workspace();
		const changed: string[] = [];
		// The other first deploy (of prod) creates the record between this one's read and its write.
		const racing: typeof host = {
			...host,
			records: {
				...host.records,
				putPreviewIfUnchanged: async (project, preview, expected) => {
					if (preview.environment === "dev" && !expected)
						expect(
							await host.records.putPreviewIfUnchanged(
								project,
								prodRecord,
								undefined,
							),
						).toBe(true);
					return host.records.putPreviewIfUnchanged(project, preview, expected);
				},
				putCatalog: async (...args) => {
					changed.push("catalog");
					return host.records.putCatalog(...args);
				},
			},
			state: async (...args) => {
				changed.push("state");
				return host.state(...args);
			},
		};
		await expect(
			deployStage({
				root,
				stage: "pr-5",
				from: "dev",
				catalog,
				build,
				buildDirectory: root,
				config: settings(racing),
				origin: "pr",
				number: 5,
			}),
		).rejects.toThrow(/Preview pr-5 belongs to environment prod, not dev/u);
		// Exactly one record, the winner's; nothing was built or deployed by the loser.
		expect(await host.records.getPreview("shop", "pr-5")).toEqual(prodRecord);
		expect(changed).toEqual([]);
		expect(await host.records.getReceipt("shop", "pr-5")).toBeUndefined();
	});

	const madeFrom = (directory: string) => ({
		repository: "acme/mono",
		directory,
	});
	/** A host that notes everything a deploy would change past the preview's record. */
	const watched = (host: ReturnType<typeof localHost>) => {
		const changed: string[] = [];
		const watching: typeof host = {
			...host,
			records: {
				...host.records,
				putCatalog: async (...args) => {
					changed.push("catalog");
					return host.records.putCatalog(...args);
				},
				putReceiptIfUnchanged: async (...args) => {
					changed.push("receipt");
					return host.records.putReceiptIfUnchanged(...args);
				},
			},
			state: async (...args) => {
				changed.push("state");
				return host.state(...args);
			},
		};
		return { changed, watching };
	};

	it("refuses a branch's deploy of a preview before anything is written", async () => {
		const { root, host } = workspace();
		const { changed, watching } = watched(host);
		await expect(
			deployStage({
				root,
				stage: "pr-5",
				from: "prod",
				catalog,
				build,
				buildDirectory: root,
				config: settings(watching),
				origin: "branch",
				branch: "feature",
			}),
		).rejects.toThrow(
			/pr-5 is a preview, and a branch deploys only an environment/u,
		);
		expect(await host.records.getPreview("shop", "pr-5")).toBeUndefined();
		expect(changed).toEqual([]);
	});

	it("refuses a preview taking the name of an environment on file, though no longer declared", async () => {
		const { root, host } = workspace();
		const demo = receipt("demo", "2026-09-20T00:00:00.000Z");
		await putStoredReceipt(host.records, "shop", demo);
		const { changed, watching } = watched(host);
		await expect(
			deployStage({
				root,
				stage: "demo",
				from: "prod",
				catalog,
				build,
				buildDirectory: root,
				config: settings(watching),
				origin: "manual",
			}),
		).rejects.toThrow(/"demo" is an environment on this host/u);
		expect(await host.records.getPreview("shop", "demo")).toBeUndefined();
		expect(await host.records.getReceipt("shop", "demo")).toEqual(demo);
		expect(changed).toEqual([]);
	});

	it("refuses a deploy of another source onto an existing record before anything is bound, built, or recorded", async () => {
		const { root, host } = workspace();
		const existing: PreviewRecord = {
			...prodRecord,
			source: madeFrom("apps/a"),
		};
		await host.records.putPreview("shop", existing);
		const { changed, watching } = watched(host);
		await expect(
			deployStage({
				root,
				stage: "pr-5",
				from: "prod",
				catalog,
				build,
				buildDirectory: root,
				config: settings(watching),
				origin: "pr",
				number: 5,
				source: madeFrom("apps/b"),
			}),
		).rejects.toThrow(
			/Preview pr-5 of prod was made from acme\/mono \(apps\/a\), so nothing from acme\/mono \(apps\/b\) deploys to it/u,
		);
		// The record is as it was, nothing was provisioned, and no receipt names this deploy.
		expect(await host.records.getPreview("shop", "pr-5")).toEqual(existing);
		expect(changed).toEqual([]);
		expect(await host.records.getReceipt("shop", "pr-5")).toBeUndefined();
		expect(await host.records.listResources("shop")).toEqual([]);
	});

	it("lets one of two first deploys of different sources create it, and refuses the other before anything changes", async () => {
		const { root, host } = workspace();
		const winner: PreviewRecord = {
			...prodRecord,
			source: madeFrom("apps/a"),
		};
		const { changed, watching } = watched(host);
		// The other first deploy (of apps/a) creates the record between this one's read and its write.
		const racing: typeof host = {
			...watching,
			records: {
				...watching.records,
				putPreviewIfUnchanged: async (project, preview, expected) => {
					if (!expected && preview.source?.directory === "apps/b")
						expect(
							await host.records.putPreviewIfUnchanged(
								project,
								winner,
								undefined,
							),
						).toBe(true);
					return host.records.putPreviewIfUnchanged(project, preview, expected);
				},
			},
		};
		await expect(
			deployStage({
				root,
				stage: "pr-5",
				from: "prod",
				catalog,
				build,
				buildDirectory: root,
				config: settings(racing),
				origin: "pr",
				number: 5,
				source: madeFrom("apps/b"),
			}),
		).rejects.toThrow(/was made from acme\/mono \(apps\/a\)/u);
		expect(await host.records.getPreview("shop", "pr-5")).toEqual(winner);
		expect(changed).toEqual([]);
		expect(await host.records.getReceipt("shop", "pr-5")).toBeUndefined();
	});

	it("re-derives a change from what another writer left, and gives up when it keeps changing", async () => {
		const { host } = workspace();
		await host.records.putPreview("shop", prodRecord);
		let interfere = 1;
		const racing: typeof host = {
			...host,
			records: {
				...host.records,
				putPreviewIfUnchanged: async (project, preview, expected) => {
					if (interfere-- > 0 && expected)
						await host.records.putPreview(project, {
							...expected,
							sha: `other-${interfere}`,
							resources: [],
						});
					return host.records.putPreviewIfUnchanged(project, preview, expected);
				},
			},
		};
		const seen: (string | undefined)[] = [];
		const written = await updatePreview(racing, "shop", "pr-5", (previous) => {
			seen.push(previous?.sha);
			return (
				previous && {
					...previous,
					deployedAt: "2026-09-21T00:00:00.000Z",
				}
			);
		});
		expect(seen).toEqual([undefined, "other-0"]);
		expect(written).toMatchObject({
			sha: "other-0",
			deployedAt: "2026-09-21T00:00:00.000Z",
		});
		interfere = 10;
		await expect(
			updatePreview(racing, "shop", "pr-5", (previous) => previous),
		).rejects.toThrow(/record kept changing/u);
	});

	it("does not bring back or overwrite a record that changed while the reaper destroyed it", async () => {
		const { host } = workspace();
		const now = new Date("2026-09-23T00:00:00.000Z");
		const expired = (name: string): PreviewRecord => ({
			...prodRecord,
			name,
			expiresAt: "2026-09-21T00:00:00.000Z",
		});
		await host.records.putPreview("shop", expired("pr-1"));
		await host.records.putPreview("shop", expired("pr-2"));
		const renewed = {
			...expired("pr-2"),
			expiresAt: "2026-09-30T00:00:00.000Z",
		};
		const results = await reapExpired({
			host,
			application: "shop",
			now,
			destroy: async (stage) => {
				// pr-1 is removed meanwhile; pr-2 is deployed again meanwhile.
				if (stage === "pr-1") await host.records.deletePreview("shop", stage);
				else await host.records.putPreview("shop", renewed);
				throw new Error("busy");
			},
		});
		expect(
			results.map((result) => [result.stage, result.outcome, result.detail]),
		).toEqual([
			[
				"pr-1",
				"failed",
				"busy (attempt 1; its record changed meanwhile and was left as it is)",
			],
			[
				"pr-2",
				"failed",
				"busy (attempt 1; its record changed meanwhile and was left as it is)",
			],
		]);
		expect(await host.records.getPreview("shop", "pr-1")).toBeUndefined();
		expect(await host.records.getPreview("shop", "pr-2")).toEqual(renewed);
	});

	it("keeps a record a deploy changed while it was being removed", async () => {
		const { root, host } = workspace();
		const whole: Provider = {
			name: "local",
			supports: ["database", "runtime", "webApp"],
			deploy: async () => {
				throw new Error("not deployed here");
			},
			destroy: async () => undefined,
		};
		await host.records.putPreview("shop", prodRecord);
		const racing: typeof host = {
			...host,
			records: {
				...host.records,
				deletePreviewIfUnchanged: async (project, expected) => {
					await host.records.putPreview(project, {
						...expected,
						deployedAt: "2026-09-21T00:00:00.000Z",
						resources: [],
					});
					return host.records.deletePreviewIfUnchanged(project, expected);
				},
			},
		};
		await expect(
			destroyStage({
				root,
				stage: "pr-5",
				config: {
					host: racing,
					environments: { prod: { provider: whole, previews: { ttl: "1d" } } },
				},
			}),
		).rejects.toThrow(/Preview pr-5 changed while it was being removed/u);
		expect(await host.records.getPreview("shop", "pr-5")).toMatchObject({
			deployedAt: "2026-09-21T00:00:00.000Z",
		});
	});
});

describe("an environment declared under an existing preview's name", () => {
	const aws: Provider = {
		name: "aws",
		supports: ["database", "runtime", "webApp"],
		realize: () => ({}),
	};
	const whole: Provider = {
		name: "local",
		supports: ["database", "runtime", "webApp"],
		deploy: async () => {
			throw new Error("not deployed here");
		},
		destroy: async () => undefined,
	};
	const demo: PreviewRecord = {
		name: "demo",
		environment: "prod",
		origin: "manual",
		createdAt: "2026-09-20T10:00:00.000Z",
		expiresAt: "2099-01-01T00:00:00.000Z",
		resources: [],
	};
	const workspace = async () => {
		const root = mkdtempSync(join(tmpdir(), "telos-collide-"));
		mkdirSync(join(root, ".telos", "gen"), { recursive: true });
		writeFileSync(
			join(root, ".telos", "gen", "manifest.json"),
			JSON.stringify({ app: { name: "shop" } }),
		);
		const host = localHost(root);
		await host.records.putPreview("shop", demo);
		return { root, host };
	};

	it("resolves as the environment, is refused for a deploy, and addresses the preview for removal", async () => {
		const { root, host } = await workspace();
		const config: TelosConfig = {
			host,
			environments: {
				prod: { provider: aws, previews: { ttl: "1d" } },
				demo: { provider: aws },
			},
		};
		// The documented precedence holds: a configured environment comes first.
		expect(await stageTarget(config, host, "shop", "demo")).toEqual({
			kind: "environment",
			name: "demo",
		});
		await expect(
			stageTarget(config, host, "shop", "demo", undefined, "deploy"),
		).rejects.toThrow(
			/"demo" is a preview of prod; an environment cannot take its name. Deploying it as an environment is refused: remove the preview first/u,
		);
		expect(
			await stageTarget(config, host, "shop", "demo", undefined, "remove"),
		).toEqual({ kind: "preview", name: "demo", environment: "prod" });
		const build = {
			version: 1,
			application: "shop",
			catalogFingerprint: "fp",
			runtimes: [],
			databases: [],
			webApps: [],
		} as const;
		await expect(
			deployStage({
				root,
				stage: "demo",
				catalog: { application: "shop", fingerprint: "fp" } as never,
				build,
				buildDirectory: root,
				config,
			}),
		).rejects.toThrow(/Deploying it as an environment is refused/u);
		expect(await host.records.getPreview("shop", "demo")).toEqual(demo);
		expect(await host.records.getReceipt("shop", "demo")).toBeUndefined();
	});

	it("can still be removed, as the preview", async () => {
		const { root, host } = await workspace();
		await destroyStage({
			root,
			stage: "demo",
			config: {
				host,
				environments: {
					prod: { provider: whole, previews: { ttl: "1d" } },
					demo: { provider: whole },
				},
			},
		});
		expect(await host.records.getPreview("shop", "demo")).toBeUndefined();
	});
});

describe("a console run's target is deployed or removed as given, never classified again", () => {
	const whole: Provider = {
		name: "local",
		supports: ["database", "runtime", "webApp"],
		deploy: async () => {
			throw new Error("not deployed here");
		},
		destroy: async () => undefined,
	};
	const demo: PreviewRecord = {
		name: "demo",
		environment: "prod",
		origin: "manual",
		createdAt: "2026-09-20T10:00:00.000Z",
		expiresAt: "2099-01-01T00:00:00.000Z",
		resources: [],
	};
	const build = {
		version: 1,
		application: "shop",
		catalogFingerprint: "fp",
		runtimes: [
			{ name: "application", modules: [], entry: "x.js", sha256: "0" },
		],
		databases: [],
		webApps: [],
	} as const;
	const workspace = (withPreview: boolean) => {
		const root = mkdtempSync(join(tmpdir(), "telos-given-"));
		mkdirSync(join(root, ".telos", "gen"), { recursive: true });
		writeFileSync(
			join(root, ".telos", "gen", "manifest.json"),
			JSON.stringify({ app: { name: "shop" } }),
		);
		const host = localHost(root);
		const config: TelosConfig = {
			host,
			environments: {
				prod: { provider: whole, previews: { ttl: "1d" } },
				// An environment declared under the name, as stored before names were checked.
				demo: { provider: whole },
			},
		};
		return {
			root,
			host,
			config,
			ready: async () => {
				if (withPreview) await host.records.putPreview("shop", demo);
				return { root, host, config };
			},
		};
	};
	const environment: Target = { kind: "environment", name: "demo" };
	const preview: Target = {
		kind: "preview",
		name: "demo",
		environment: "prod",
	};

	it("does not remove the preview of the name when the run says environment", async () => {
		const { root, host, config } = await workspace(true).ready();
		await putStoredReceipt(
			host.records,
			"shop",
			receipt("demo", "2026-09-20T10:00:00.000Z", {
				target: preview,
			}),
		);
		await expect(
			destroyStage({ root, stage: "demo", config, target: environment }),
		).rejects.toThrow(
			/"demo" is a preview of prod; an environment cannot take its name. This removal is of environment demo/u,
		);
		expect(await host.records.getPreview("shop", "demo")).toEqual(demo);
		expect(await host.records.getReceipt("shop", "demo")).toBeDefined();
		// Said as a preview, it is the preview that goes.
		await destroyStage({ root, stage: "demo", config, target: preview });
		expect(await host.records.getPreview("shop", "demo")).toBeUndefined();
		expect(await host.records.getReceipt("shop", "demo")).toBeUndefined();
	});

	it("does not remove the configured environment when the run says preview", async () => {
		const { root, host, config } = await workspace(false).ready();
		await putStoredReceipt(
			host.records,
			"shop",
			receipt("demo", "2026-09-20T10:00:00.000Z"),
		);
		await expect(
			destroyStage({ root, stage: "demo", config, target: preview }),
		).rejects.toThrow(
			/"demo" is configured as an environment, and no preview of that name is on record: removing preview demo of prod is refused/u,
		);
		expect(await host.records.getReceipt("shop", "demo")).toBeDefined();
		// Said as an environment, it is the environment that goes.
		await destroyStage({ root, stage: "demo", config, target: environment });
		expect(await host.records.getReceipt("shop", "demo")).toBeUndefined();
	});

	it("refuses a deploy whose target the records contradict, before anything changes", async () => {
		const deploy = (
			root: string,
			config: TelosConfig,
			target: Target,
			stage = "demo",
		) =>
			deployStage({
				root,
				stage,
				catalog: {
					application: "shop",
					fingerprint: "fp",
					routes: [],
					secrets: [],
				} as never,
				build,
				buildDirectory: root,
				config,
				target,
			});
		const collided = await workspace(true).ready();
		await expect(
			deploy(collided.root, collided.config, environment),
		).rejects.toThrow(/Deploying it as an environment is refused/u);
		await expect(
			deploy(collided.root, collided.config, preview),
		).rejects.toThrow(/deploying preview demo of prod is refused/u);
		await expect(
			deploy(collided.root, collided.config, {
				kind: "preview",
				name: "other",
				environment: "prod",
			}),
		).rejects.toThrow(
			/This run is for preview other of prod, not stage "demo"/u,
		);
		expect(await collided.host.records.getPreview("shop", "demo")).toEqual(
			demo,
		);
		// A preview's first deploy of a name no prefix rule recognizes is the preview the run says, with its base.
		const fresh = await workspace(false).ready();
		await expect(
			deploy(
				fresh.root,
				fresh.config,
				{
					kind: "preview",
					name: "feature",
					environment: "prod",
				},
				"feature",
			),
		).rejects.toThrow("not deployed here");
		expect(
			await fresh.host.records.getPreview("shop", "feature"),
		).toMatchObject({ name: "feature", environment: "prod" });
	});
});

describe("a preview removal cut short", () => {
	const whole: Provider = {
		name: "local",
		supports: ["database", "runtime", "webApp"],
		destroy: async () => undefined,
	};
	const pr7: PreviewRecord = {
		name: "pr-7",
		environment: "prod",
		origin: "pr",
		number: 7,
		createdAt: "2026-09-20T10:00:00.000Z",
		deployedAt: "2026-09-20T10:00:00.000Z",
		expiresAt: "2099-01-01T00:00:00.000Z",
		resources: [],
	};
	const target: Target = { kind: "preview", name: "pr-7", environment: "prod" };
	/** A deployed preview whose removal fails at `cut` once. */
	const workspace = async (
		cut: "deleteReceiptIfUnchanged" | "deletePreviewIfUnchanged",
	) => {
		const root = mkdtempSync(join(tmpdir(), "telos-cut-"));
		mkdirSync(join(root, ".telos", "gen"), { recursive: true });
		writeFileSync(
			join(root, ".telos", "gen", "manifest.json"),
			JSON.stringify({ app: { name: "shop" } }),
		);
		const host = localHost(root);
		await host.records.putPreview("shop", pr7);
		await putStoredReceipt(
			host.records,
			"shop",
			receipt("pr-7", "2026-09-20T10:00:00.000Z", { target }),
		);
		let failed = false;
		const cutting: typeof host = {
			...host,
			records: {
				...host.records,
				[cut]: async (...args: never[]) => {
					if (!failed) {
						failed = true;
						throw new Error("cut short");
					}
					return (host.records[cut] as (...args: never[]) => unknown)(...args);
				},
			},
		};
		const config: TelosConfig = {
			host: cutting,
			environments: { prod: { provider: whole, previews: { ttl: "1d" } } },
		};
		return { root, host, config };
	};

	it("after its record went: the receipt left behind reads as the preview, and removing it again finishes", async () => {
		const { root, host, config } = await workspace("deleteReceiptIfUnchanged");
		await expect(destroyStage({ root, stage: "pr-7", config })).rejects.toThrow(
			"cut short",
		);
		// The record is gone; the receipt still names the preview, and is read as it.
		expect(await host.records.getPreview("shop", "pr-7")).toMatchObject({
			name: "pr-7",
			environment: "prod",
		});
		expect(await host.records.listPreviews("shop")).toEqual([
			expect.objectContaining({ name: "pr-7", environment: "prod" }),
		]);
		expect(
			await stageTarget(config, host, "shop", "pr-7", undefined, "remove"),
		).toEqual(target);
		// So does a removal the console requested as that preview.
		await destroyStage({ root, stage: "pr-7", config, target });
		expect(await host.records.getPreview("shop", "pr-7")).toBeUndefined();
		expect(await host.records.getReceipt("shop", "pr-7")).toBeUndefined();
	});

	it("before its record went: both are kept, and removing it again finishes", async () => {
		const { root, host, config } = await workspace("deletePreviewIfUnchanged");
		await expect(destroyStage({ root, stage: "pr-7", config })).rejects.toThrow(
			"cut short",
		);
		expect(await host.records.getPreview("shop", "pr-7")).toEqual(pr7);
		expect(await host.records.getReceipt("shop", "pr-7")).toBeDefined();
		await destroyStage({ root, stage: "pr-7", config });
		expect(await host.records.getPreview("shop", "pr-7")).toBeUndefined();
		expect(await host.records.getReceipt("shop", "pr-7")).toBeUndefined();
	});
});

describe("removing a preview needs only its base's entry", () => {
	const aws: Provider = {
		name: "aws",
		supports: ["database", "runtime", "webApp"],
		realize: () => ({}),
	};
	const neon: Provider = { name: "neon", supports: ["database"] };
	const workspace = () => {
		const root = mkdtempSync(join(tmpdir(), "telos-remove-"));
		mkdirSync(join(root, ".telos", "gen"), { recursive: true });
		writeFileSync(
			join(root, ".telos", "gen", "manifest.json"),
			JSON.stringify({ app: { name: "shop" } }),
		);
		return { root, host: localHost(root) };
	};
	const at = "2026-09-20T10:00:00.000Z";
	const instance = (owner: Target) => ({
		kind: "database" as const,
		name: "Shop",
		owner,
		provider: { neon: {} },
		status: "ready" as const,
		generation: "g1",
		createdAt: at,
		updatedAt: at,
	});
	/** pr-3 of dev, recorded to share dev's instance. */
	const old: PreviewRecord = {
		name: "pr-3",
		environment: "dev",
		origin: "pr",
		number: 3,
		createdAt: at,
		expiresAt: "2026-09-21T10:00:00.000Z",
		resources: [
			{
				kind: "database",
				name: "Shop",
				use: "share",
				instance: { kind: "database", name: "Shop", owner: dev_ },
			},
		],
	};

	it("refuses a preview whose base the configuration no longer declares, saying what is missing", async () => {
		const { root, host } = workspace();
		await host.records.putPreview("shop", decodePreviewRecord(old));
		const error = await destroyStage({
			root,
			stage: "pr-3",
			config: { host, environments: { prod: { provider: aws } } },
		}).catch((caught: Error) => caught);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toBe(
			'Preview pr-3 cannot be removed with this configuration: its base environment "dev" is not declared in it, so the provider the preview was made with is unknown. Declare dev again with the provider it had, then remove the preview.',
		);
		expect(await host.records.getPreview("shop", "pr-3")).toBeDefined();
	});

	it.skipIf(!pulumiInstalled())(
		"removes a preview whose base has turned previews off, with its instances and record, then its base",
		async () => {
			const { root, host } = workspace();
			await host.records.putPreview("shop", decodePreviewRecord(old));
			await host.records.putResource("shop", instance(pr("pr-1")));
			await host.records.putResource("shop", instance(pr("pr-3")));
			await host.records.putResource("shop", instance(dev_));
			await putStoredReceipt(host.records, "shop", receipt("dev", at));
			// Previews of dev were turned off after pr-3 was made.
			const settings: TelosConfig = {
				host,
				environments: { dev: { provider: aws } },
			};
			const removed: string[] = [];
			const runner: ResourceRunner = {
				up: async () => {
					throw new Error("nothing is made");
				},
				destroy: async (run) => {
					removed.push(`${run.instance.owner.name}.${run.instance.name}`);
				},
			};
			const remove = (stage: string) =>
				destroyStage({
					root,
					stage,
					config: settings,
					runner,
					materialize: async () => neon,
				});
			// Its base waits for it, previews turned on or not.
			await expect(remove("dev")).rejects.toThrow(
				/Environment "dev" is the base of preview\(s\) pr-3. Remove those first: close their pull requests, or remove each on its page in Telos Console \(Remove preview\)./u,
			);
			await remove("pr-3");
			expect(removed).toEqual(["pr-3.Shop"]);
			expect(await host.records.getPreview("shop", "pr-3")).toBeUndefined();
			expect(
				(await host.records.listResources("shop")).map((i) => i.owner),
			).toEqual([dev_, pr("pr-1")]);
			await remove("dev");
			expect(await host.records.getReceipt("shop", "dev")).toBeUndefined();
		},
		120_000,
	);
});

describe("what a message says to remove a preview with", () => {
	const hosted: Provider = {
		name: "aws",
		supports: ["database", "runtime", "webApp"],
		realize: () => ({}),
	};
	const local: Provider = { name: "local", supports: ["runtime"] };

	it("is the console for a hosted base, the CLI for a local one, and neutral when unknown", () => {
		const config: TelosConfig = {
			environments: {
				prod: { provider: hosted, previews: { ttl: "1d" } },
				dev: { provider: local, previews: { ttl: "1d" } },
			},
		};
		expect(removalRoute(config, "prod")).toBe("console");
		expect(removalRoute(config, "dev")).toBe("cli");
		expect(removalRoute(config, "gone")).toBeUndefined();
		expect(
			removalRoute({ environments: { dev: { provider: local } } }, "gone"),
		).toBe("cli");
	});

	it("never names telos destroy for a hosted preview", async () => {
		const root = mkdtempSync(join(tmpdir(), "telos-advice-"));
		mkdirSync(join(root, ".telos", "gen"), { recursive: true });
		writeFileSync(
			join(root, ".telos", "gen", "manifest.json"),
			JSON.stringify({ app: { name: "shop" } }),
		);
		const host = localHost(root);
		const record: PreviewRecord = {
			name: "pr-5",
			environment: "prod",
			origin: "pr",
			number: 5,
			createdAt: "2026-09-20T10:00:00.000Z",
			expiresAt: "2099-01-01T00:00:00.000Z",
			resources: [],
		};
		await host.records.putPreview("shop", record);
		const whole: Provider = {
			name: "aws",
			supports: ["database", "runtime", "webApp"],
			deploy: async () => {
				throw new Error("not deployed here");
			},
			destroy: async () => undefined,
		};
		const prod = { provider: whole, previews: { ttl: "1d" } };
		const config: TelosConfig = {
			host,
			environments: {
				prod,
				staging: { provider: whole, previews: { ttl: "1d" } },
				"pr-5": { provider: whole },
			},
		};
		await putStoredReceipt(
			host.records,
			"shop",
			receipt("prod", record.createdAt),
		);
		const messages = await Promise.all([
			// A deploy naming another base.
			stageTarget(
				{ ...config, environments: { prod } },
				host,
				"shop",
				"pr-5",
				"staging",
			).catch((error: Error) => error.message),
			// An environment declared under the preview's name.
			stageTarget(config, host, "shop", "pr-5", undefined, "deploy").catch(
				(error: Error) => error.message,
			),
			// The base of a preview.
			destroyStage({ root, stage: "prod", config }).catch(
				(error: Error) => error.message,
			),
			// A preview changed while it was being removed.
			destroyStage({
				root,
				stage: "pr-5",
				config: {
					...config,
					host: {
						...host,
						records: {
							...host.records,
							deletePreviewIfUnchanged: async (project, expected) => {
								await host.records.putPreview(project, {
									...expected,
									deployedAt: "2026-09-21T00:00:00.000Z",
									resources: [],
								});
								return host.records.deletePreviewIfUnchanged(project, expected);
							},
						},
					},
				},
			}).catch((error: Error) => error.message),
		]);
		expect(messages).toEqual([
			expect.stringMatching(/base cannot change/u),
			expect.stringMatching(/Deploying it as an environment is refused/u),
			expect.stringMatching(/is the base of preview\(s\) pr-5/u),
			expect.stringMatching(/changed while it was being removed/u),
		]);
		for (const message of messages) {
			expect(message).not.toMatch(/telos destroy/u);
			expect(message).toMatch(/Telos Console/u);
		}
	});
});

describe("removing a preview that no longer exists", () => {
	const whole: Provider = {
		name: "local",
		supports: ["database", "runtime", "webApp"],
		deploy: async () => {
			throw new Error("not deployed here");
		},
		destroy: async () => {
			throw new Error("nothing is torn down");
		},
	};
	const workspace = () => {
		const root = mkdtempSync(join(tmpdir(), "telos-gone-"));
		mkdirSync(join(root, ".telos", "gen"), { recursive: true });
		writeFileSync(
			join(root, ".telos", "gen", "manifest.json"),
			JSON.stringify({ app: { name: "shop" } }),
		);
		return root;
	};
	const settings: TelosConfig = {
		environments: { prod: { provider: whole, previews: { ttl: "1d" } } },
	};

	it("succeeds with nothing to do for a console run that names it, and stays an error by hand", async () => {
		const root = workspace();
		const logged: string[] = [];
		await expect(
			destroyStage({
				root,
				stage: "pr-5",
				config: settings,
				target: { kind: "preview", name: "pr-5", environment: "prod" },
				log: (line) => logged.push(line),
			}),
		).resolves.toBeUndefined();
		expect(logged).toEqual([
			"preview pr-5 of prod does not exist; nothing to remove",
		]);
		await expect(
			destroyStage({ root, stage: "pr-5", config: settings }),
		).rejects.toThrow();
	});
});

describe("removing an environment no deploy completed", () => {
	const whole: Provider = {
		name: "local",
		supports: ["database", "runtime", "webApp"],
		deploy: async () => {
			throw new Error("not deployed here");
		},
		destroy: async () => {
			throw new Error("nothing is torn down");
		},
	};
	const workspace = () => {
		const root = mkdtempSync(join(tmpdir(), "telos-never-"));
		mkdirSync(join(root, ".telos", "gen"), { recursive: true });
		writeFileSync(
			join(root, ".telos", "gen", "manifest.json"),
			JSON.stringify({ app: { name: "shop" } }),
		);
		return root;
	};
	const settings: TelosConfig = {
		environments: { staging: { provider: whole } },
	};
	const staging: Target = { kind: "environment", name: "staging" };

	it("succeeds with nothing to do for a console run, and stays an error by hand", async () => {
		const root = workspace();
		const logged: string[] = [];
		await expect(
			destroyStage({
				root,
				stage: "staging",
				config: settings,
				target: staging,
				log: (line) => logged.push(line),
			}),
		).resolves.toBeUndefined();
		expect(logged).toEqual([
			"no deploy of staging completed, and none left anything to tear down; nothing to remove",
		]);
		await expect(
			destroyStage({ root, stage: "staging", config: settings }),
		).rejects.toThrow('Stage "staging" has no receipt; nothing to destroy.');
	});
});
