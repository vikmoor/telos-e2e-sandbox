import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { writeStageDocument } from "./commands/setup.ts";
import { parseGithubRepository } from "./git.ts";
import { renderPreviewWorkflow } from "./preview-workflow.ts";

describe("parseGithubRepository", () => {
	it("reads owner/name from every GitHub remote spelling", () => {
		for (const remote of [
			"https://github.com/acme/shop.git",
			"https://github.com/acme/shop",
			"git@github.com:acme/shop.git",
			"ssh://git@github.com/acme/shop.git",
			"https://github.com/acme/shop/",
		])
			expect(parseGithubRepository(remote)).toBe("acme/shop");
		expect(
			parseGithubRepository("https://gitlab.com/acme/shop.git"),
		).toBeUndefined();
	});
});

describe("renderPreviewWorkflow", () => {
	it("targets the app directory and region and stays inert without the role variable", () => {
		const yaml = renderPreviewWorkflow({
			appDir: "examples/shop",
			region: "us-east-2",
		});
		expect(yaml).toContain("APP_DIR: examples/shop");
		expect(yaml).toContain("AWS_REGION: us-east-2");
		expect(yaml).toContain("TELOS_AWS_PROFILE: ambient");
		expect(yaml).toContain(`TELOS_WORKSPACE: \${{ vars.TELOS_WORKSPACE }}`);
		expect(yaml.match(/vars\.TELOS_PREVIEW_AWS_ROLE != ''/gu)).toHaveLength(3);
		expect(yaml.match(/vars\.TELOS_WORKSPACE != ''/gu)).toHaveLength(3);
		expect(yaml).toContain("bun --silent telos preview list --json");
		expect(yaml).toContain("head.repo.full_name == github.repository");
		expect(yaml).toContain("telos preview reap");
	});
});

/** Roots under this package, so legacy config fixtures can import telos/platform. */
const roots: string[] = [];
const scratch = () => {
	const root = mkdtempSync(join(import.meta.dirname, "..", ".scratch-setup-"));
	roots.push(root);
	return root;
};
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe("writeStageDocument", () => {
	it("writes the stage, DNS, and previews into this machine's document", async () => {
		const root = scratch();
		const notes = await writeStageDocument(
			root,
			"shop",
			{
				host: "local",
				stage: "dev",
				provider: "aws",
				region: "us-east-2",
				byo: {},
				yes: true,
				deploy: false,
				databases: "neon",
				previews: {
					url: "https://{stage}.preview.example.com",
					dns: "cloudflare",
					cloudflareZoneId: "zone1",
				},
			},
			{ runtimes: ["application"], databases: ["Shop"], webApps: ["Shop"] },
		);
		expect(notes).toEqual([
			"environment dev saved in the workspace's config for shop, with previews",
			"database Shop is not created by setup; create it with: telos resource create database Shop --env dev --on neon",
		]);
		expect(existsSync(join(root, "telos.config.ts"))).toBe(false);
		const document = JSON.parse(
			readFileSync(join(root, ".telos", "config", "shop.json"), "utf8"),
		) as {
			version: number;
			environments: Record<string, unknown>;
		};
		expect(document.version).toBe(5);
		expect(document.environments).toEqual({
			dev: {
				provider: { aws: { region: "us-east-2" } },
				dns: { cloudflare: { zoneId: "zone1" } },
				previews: { ttl: "7d", url: "https://{stage}.preview.example.com" },
			},
		});
	});

	it("leaves a config file that declares environments in code alone", async () => {
		const root = scratch();
		writeFileSync(
			join(root, "telos.config.ts"),
			'import { aws } from "@telos/provider-aws";\nimport { defineTelosConfig } from "telos/platform";\nexport default defineTelosConfig({ environments: { prod: { provider: aws({ region: "us-east-1" }) } } });\n',
		);
		const notes = await writeStageDocument(
			root,
			"shop",
			{
				host: "local",
				stage: "dev",
				provider: "local",
				byo: {},
				yes: true,
				deploy: false,
			},
			{ runtimes: [], databases: [], webApps: [] },
		);
		expect(notes[0]).toContain("declares environments in code (prod)");
	});
});
