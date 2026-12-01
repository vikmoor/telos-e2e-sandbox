import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgetConfig, localHost, overrideConfig } from "@telos/control-plane";
import { type Host, RESOURCE_JOB_ENV } from "telos/platform";
import { type FixtureRecords, withFixtures } from "telos/platform/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resource, workTarget } from "./resource.ts";

let root: string;
let host: Host & { readonly records: FixtureRecords };
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "telos-resource-cli-"));
	host = withFixtures(localHost(root));
	overrideConfig(root, { environments: {}, host });
	// Not a console job: the CLI is on its own.
	vi.stubEnv("TELOS_API_URL", "");
	vi.stubEnv("TELOS_JOB_TOKEN", "");
	vi.stubEnv("TELOS_JOB", "");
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

it.each(["create", "destroy"])(
	"refuses direct resource %s outside a Console job",
	async (action) => {
		await expect(
			run(action, "database", "Shop", "--env", "prod"),
		).rejects.toThrow("Telos Console");
		expect(await host.records.listResources("shop")).toEqual([]);
	},
);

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
			workTarget(host, "shop", "pr-7", {
				action: "destroy",
				kind: "database",
				name: "Shop",
			}),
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

	it("refuses builds that name no resource job", async () => {
		await previewWithShop();
		vi.stubEnv(RESOURCE_JOB_ENV, "");
		const destroy = {
			action: "destroy",
			kind: "database",
			name: "Shop",
		} as const;
		await expect(workTarget(host, "shop", "pr-7", destroy)).rejects.toThrow(
			/names no instance and owner/u,
		);
	});
});
