import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgetConfig, localHost, overrideConfig } from "@telos/control-plane";
import { CONSOLE_QUEUES, type Host, RESOURCE_JOB_ENV } from "telos/platform";
import { type FixtureRecords, withFixtures } from "telos/platform/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resource, workTarget } from "./resource.ts";

vi.mock("./secret.ts", () => ({
	readValue: async () => "postgres://app:secret@db.example.test:5432/shop",
}));

let root: string;
let host: Host & { readonly records: FixtureRecords };
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "telos-resource-cli-"));
	host = withFixtures(localHost(root));
	overrideConfig(root, { environments: {}, host });
	// Not a console job: the CLI is on its own.
	vi.stubEnv("TELOS_CONSOLE_HOST", "");
	vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
	forgetConfig(root);
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

const run = (...args: string[]) =>
	resource.run({ root, args: [...args, "--project", "shop"] });

/** The console has `action` queued on database Shop in prod. */
async function consoleWorkOnShop(action: string): Promise<void> {
	await host.secrets.set(
		CONSOLE_QUEUES.project,
		CONSOLE_QUEUES.stage,
		CONSOLE_QUEUES.resourceJobs,
		JSON.stringify([
			{
				id: "job-1",
				project: "shop",
				owner: { kind: "environment", name: "prod" },
				kind: "database",
				name: "Shop",
				action,
				status: "queued",
				createdAt: "2026-11-17T00:00:00.000Z",
			},
		]),
	);
}

async function recorded(provider: Record<string, Record<string, unknown>>) {
	const fields = {
		kind: "database",
		name: "Shop",
		owner: { kind: "environment", name: "prod" },
		status: "ready",
		generation: "g1",
		createdAt: "2026-11-17T00:00:00.000Z",
		updatedAt: "2026-11-17T00:00:00.000Z",
	} as const;
	await host.records.putResource(
		"shop",
		"external" in provider
			? {
					...fields,
					provider: { external: {} },
					details: { host: "db.example.test" },
					source: "external",
				}
			: { ...fields, provider },
	);
}

const busy =
	/The console has \w+ queued or running on database Shop in prod. Wait for it to finish, or do this in the console./u;

describe("telos resource, outside a console job", () => {
	it("refuses to create a database while the console has work on it", async () => {
		await consoleWorkOnShop("create");
		await expect(
			run(
				"create",
				"database",
				"Shop",
				"--env",
				"prod",
				"--on",
				"neon",
				"--region",
				"aws-us-east-2",
			),
		).rejects.toThrow(busy);
		expect(await host.records.listResources("shop")).toEqual([]);
	});

	it("refuses to delete a database while the console has work on it", async () => {
		await recorded({ neon: { region: "aws-us-east-2" } });
		await consoleWorkOnShop("destroy");
		await expect(
			run("destroy", "database", "Shop", "--env", "prod", "--yes"),
		).rejects.toThrow(busy);
		expect(
			(await host.records.listResources("shop")).map((r) => r.status),
		).toEqual(["ready"]);
	});

	it("refuses to record an external database while the console has work on it, and records it once there is none", async () => {
		const create = () =>
			run(
				"create",
				"database",
				"Shop",
				"--env",
				"prod",
				"--on",
				"external",
				"--no-check",
			);
		await consoleWorkOnShop("adopt");
		await expect(create()).rejects.toThrow(busy);
		expect(await host.records.listResources("shop")).toEqual([]);
		await host.secrets.unset(
			CONSOLE_QUEUES.project,
			CONSOLE_QUEUES.stage,
			CONSOLE_QUEUES.resourceJobs,
		);
		await create();
		expect(await host.records.listResources("shop")).toMatchObject([
			{ provider: { external: {} }, status: "ready" },
		]);
	});

	it("refuses to forget an external database while the console has work on it", async () => {
		await recorded({ external: {} });
		await consoleWorkOnShop("forget");
		await expect(
			run("destroy", "database", "Shop", "--env", "prod", "--yes"),
		).rejects.toThrow(busy);
		expect(await host.records.listResources("shop")).toHaveLength(1);
	});

	it("refuses to record an external database under a preview's name", async () => {
		await host.records.putPreview("shop", {
			name: "pr-7",
			environment: "prod",
			origin: "pr",
			number: 7,
			createdAt: "2026-11-17T00:00:00.000Z",
			expiresAt: "2026-11-24T00:00:00.000Z",
			resources: [],
		});
		await expect(
			run(
				"create",
				"database",
				"Shop",
				"--env",
				"pr-7",
				"--on",
				"external",
				"--no-check",
			),
		).rejects.toThrow(
			/preview pr-7 of prod cannot hold an external database: a preview's resources are copies of its base environment's, and it uses prod's external database. Record it in prod./u,
		);
		expect(await host.records.listResources("shop")).toEqual([]);
	});

	it("forks only from an environment, classifying the name as any other", async () => {
		await host.records.putPreview("shop", {
			name: "pr-3",
			environment: "prod",
			origin: "pr",
			number: 3,
			createdAt: "2026-11-17T00:00:00.000Z",
			expiresAt: "2026-11-24T00:00:00.000Z",
			resources: [],
		});
		await expect(
			run(
				"create",
				"database",
				"Shop",
				"--env",
				"staging",
				"--on",
				"neon",
				"--fork",
				"pr-3",
			),
		).rejects.toThrow(
			/--fork names preview pr-3 of prod; only an environment's instance can be forked/u,
		);
	});
});

describe("telos resource create for a preview", () => {
	const preview = (resources?: readonly Record<string, unknown>[]) =>
		host.records.putPreview("shop", {
			name: "pr-3",
			environment: "prod",
			origin: "pr",
			number: 3,
			createdAt: "2026-11-17T00:00:00.000Z",
			expiresAt: "2026-11-24T00:00:00.000Z",
			...(resources ? { resources } : {}),
		} as never);
	const create = (...extra: string[]) =>
		run(
			"create",
			"database",
			"Shop",
			"--env",
			"pr-3",
			"--on",
			"neon",
			...extra,
		);

	it("is refused before its deploy has recorded a decision, beside a share, and against the recorded data", async () => {
		await preview([]);
		await expect(create()).rejects.toThrow(
			/no decision recorded for database Shop: a preview's instances are made by its deploy/u,
		);
		await preview([
			{
				kind: "database",
				name: "Shop",
				use: "share",
				instance: {
					kind: "database",
					name: "Shop",
					owner: { kind: "environment", name: "prod" },
				},
			},
		]);
		await expect(create()).rejects.toThrow(
			/recorded to share database Shop of prod, so it has no instance of its own/u,
		);
		await preview([
			{ kind: "database", name: "Shop", use: "own", data: "fresh" },
		]);
		await expect(create("--fork", "prod")).rejects.toThrow(
			/recorded to own a fresh, empty database Shop: make it without --fork/u,
		);
		expect(await host.records.listResources("shop")).toEqual([]);
	});
});

describe("telos resource, in a console resource job", () => {
	const pr7 = { kind: "preview", name: "pr-7", environment: "prod" } as const;
	/** The job the console's build is given (`ConsoleResourceJob`), as JSON in its environment. */
	const job = (fields: Record<string, unknown>) =>
		vi.stubEnv(
			RESOURCE_JOB_ENV,
			JSON.stringify({
				job: "job-1",
				project: "shop",
				action: "destroy",
				kind: "database",
				name: "Shop",
				...fields,
			}),
		);
	/** Preview pr-7 of prod, on record, with an instance of its own. */
	async function previewWithShop(): Promise<void> {
		await host.records.putPreview("shop", {
			name: "pr-7",
			environment: "prod",
			origin: "pr",
			number: 7,
			createdAt: "2026-11-17T00:00:00.000Z",
			expiresAt: "2026-11-24T00:00:00.000Z",
			resources: [],
		});
		await host.records.putResource("shop", {
			kind: "database",
			name: "Shop",
			owner: pr7,
			provider: { neon: { region: "aws-us-east-2" } },
			status: "ready",
			generation: "g1",
			createdAt: "2026-11-17T00:00:00.000Z",
			updatedAt: "2026-11-17T00:00:00.000Z",
		});
	}

	it("works on the owner the console resolved, and refuses one the records disagree with before any work", async () => {
		await previewWithShop();
		// The console queued it as environment pr-7's; resolving the name again would find the preview.
		job({ owner: { kind: "environment", name: "pr-7" } });
		await expect(
			run("destroy", "database", "Shop", "--env", "pr-7", "--yes"),
		).rejects.toThrow(
			/database Shop in pr-7 belongs to preview pr-7 of prod, not environment pr-7\. This resource job was requested for environment pr-7, so it changes nothing\./u,
		);
		expect(
			(await host.records.listResources("shop")).map((r) => r.status),
		).toEqual(["ready"]);
		job({ owner: pr7 });
		await expect(
			workTarget(host, "shop", "pr-7", {
				action: "destroy",
				kind: "database",
				name: "Shop",
			}),
		).resolves.toEqual(pr7);
	});

	it("refuses a job for another stage, base, or work", async () => {
		await previewWithShop();
		const destroy = {
			action: "destroy",
			kind: "database",
			name: "Shop",
		} as const;
		job({ owner: { kind: "environment", name: "prod" } });
		await expect(workTarget(host, "shop", "pr-7", destroy)).rejects.toThrow(
			/This resource job is for database Shop in environment prod, not stage "pr-7"/u,
		);
		job({ owner: { ...pr7, environment: "staging" } });
		await expect(workTarget(host, "shop", "pr-7", destroy)).rejects.toThrow(
			/Preview pr-7 belongs to environment prod, not staging/u,
		);
		job({ owner: pr7, action: "create" });
		await expect(workTarget(host, "shop", "pr-7", destroy)).rejects.toThrow(
			/This console resource job is to create database Shop in project shop, not to destroy database Shop in project shop/u,
		);
		job({ owner: "pr-7" });
		await expect(workTarget(host, "shop", "pr-7", destroy)).rejects.toThrow(
			/Invalid console resource job/u,
		);
	});

	it("resolves the stage by hand, and refuses a console job's build that names no owner", async () => {
		await previewWithShop();
		vi.stubEnv(RESOURCE_JOB_ENV, "");
		const destroy = {
			action: "destroy",
			kind: "database",
			name: "Shop",
		} as const;
		await expect(workTarget(host, "shop", "pr-7", destroy)).resolves.toEqual(
			pr7,
		);
		vi.stubEnv(
			"TELOS_CONSOLE_HOST",
			JSON.stringify({ account: "123456789012", region: "us-east-1" }),
		);
		await expect(workTarget(host, "shop", "pr-7", destroy)).rejects.toThrow(
			/names no instance and owner/u,
		);
	});
});
