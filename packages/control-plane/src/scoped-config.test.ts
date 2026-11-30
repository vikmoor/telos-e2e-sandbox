import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConfigDocument, PreviewTarget } from "telos/platform";
import { withFixtures } from "telos/platform/fixtures";
import { describe, expect, it } from "vitest";
import { materializeConfig } from "./document.ts";
import { destroyStage } from "./index.ts";
import { localHost } from "./local-host.ts";

const ROOT = join(import.meta.dirname, "..", "..", "..", "examples", "shop");

/** Dev and prod, where only prod names the connection `aws:old`, which the workspace no longer holds. */
const frozen: ConfigDocument = {
	version: 5,
	environments: {
		dev: { provider: { local: {} }, previews: { ttl: "1d" } },
		prod: {
			provider: { aws: { region: "us-east-1", connection: "aws:old" } },
			branch: "main",
		},
	},
} as ConfigDocument;

describe("materializing a frozen document for one target", () => {
	it("makes providers only for the environment the job needs, keeping every other by name and settings", async () => {
		const root = mkdtempSync(join(tmpdir(), "telos-scoped-"));
		try {
			const host = localHost(root);
			// The whole document needs every connection it names.
			await expect(
				materializeConfig(frozen, { root: ROOT, host }),
			).rejects.toThrow(/connection "aws:old" is not connected/u);
			const config = await materializeConfig(frozen, {
				root: ROOT,
				host,
				only: "dev",
			});
			expect(Object.keys(config.environments)).toEqual(["dev", "prod"]);
			expect(config.environments.dev?.provider.name).toBe("local");
			// Listed, for names to be classified against, but nothing made or read for it.
			expect(config.environments.prod?.provider).toMatchObject({
				name: "aws",
				supports: [],
			});
			expect(config.environments.prod?.branch).toBe("main");
			// A missing connection the target does need still stops it, saying which.
			await expect(
				materializeConfig(frozen, { root: ROOT, host, only: "prod" }),
			).rejects.toThrow(
				'Environment "prod" provider: connection "aws:old" is not connected. Connect it under Workspace, Connections.',
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("removes a preview after an unrelated environment's connection in its frozen settings was deleted", async () => {
		const root = mkdtempSync(join(tmpdir(), "telos-scoped-"));
		try {
			mkdirSync(join(root, ".telos", "gen"), { recursive: true });
			writeFileSync(
				join(root, ".telos", "gen", "manifest.json"),
				JSON.stringify({ app: { name: "shop" } }),
			);
			const host = withFixtures(localHost(root));
			const preview: PreviewTarget = {
				kind: "preview",
				name: "pr-3",
				environment: "dev",
			};
			// Its first deploy failed: its record is all there is.
			await host.records.putPreview("shop", {
				name: "pr-3",
				environment: "dev",
				origin: "pr",
				number: 3,
				createdAt: "2026-11-01T10:00:00.000Z",
				expiresAt: "2099-01-01T00:00:00.000Z",
				resources: [],
			});
			const config = await materializeConfig(frozen, {
				root: ROOT,
				host,
				only: preview.environment,
			});
			await destroyStage({ root, stage: "pr-3", target: preview, config });
			expect(await host.records.getPreview("shop", "pr-3")).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
