import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Provider, TelosConfig } from "telos/platform";
import { expect, it } from "vitest";
import { deployStage, localHost } from "./index.ts";

it("records on each receipt what deployed: the environment, or the preview and its base", async () => {
	const root = mkdtempSync(join(tmpdir(), "telos-receipt-target-"));
	try {
		mkdirSync(join(root, ".telos", "gen"), { recursive: true });
		writeFileSync(
			join(root, ".telos", "gen", "manifest.json"),
			JSON.stringify({ app: { name: "shop" } }),
		);
		const host = localHost(root);
		// A provider that realizes the whole stage by itself, so nothing else runs.
		const whole: Provider = {
			name: "local",
			supports: ["database", "runtime", "webApp"],
			deploy: async (context) => ({
				receipt: {
					version: 1,
					application: "shop",
					stage: context.stage,
					provider: "local",
					deployedAt: new Date().toISOString(),
					catalogFingerprint: "fp",
					runtimes: [],
					databases: [],
					webApps: [],
				},
			}),
		};
		const config: TelosConfig = {
			host,
			environments: { dev: { provider: whole, previews: { ttl: "1d" } } },
		};
		const deploy = (stage: string, from?: string) =>
			deployStage({
				root,
				stage,
				...(from ? { from } : {}),
				catalog: {
					application: "shop",
					fingerprint: "fp",
					routes: [],
					secrets: [],
				} as never,
				build: {
					version: 1,
					application: "shop",
					catalogFingerprint: "fp",
					runtimes: [
						{ name: "application", modules: [], entry: "x.js", sha256: "0" },
					],
					databases: [],
					webApps: [],
				} as never,
				buildDirectory: root,
				config,
			});
		const dev = await deploy("dev");
		const preview = await deploy("pr-4", "dev");
		expect(dev.target).toEqual({ kind: "environment", name: "dev" });
		expect(preview.target).toEqual({
			kind: "preview",
			name: "pr-4",
			environment: "dev",
		});
		// Written down, not worked out on reading.
		const stored = (stage: string) =>
			JSON.parse(
				readFileSync(
					join(root, ".telos", "stages", stage, "receipt.json"),
					"utf8",
				),
			);
		expect(stored("dev").target).toEqual({ kind: "environment", name: "dev" });
		expect(stored("pr-4").target).toEqual({
			kind: "preview",
			name: "pr-4",
			environment: "dev",
		});
		expect((await host.records.getReceipt("shop", "pr-4"))?.target).toEqual(
			preview.target,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
