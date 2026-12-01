import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { build, readBuildManifest } from "./build.ts";

vi.mock("@telos/compiler", () => ({
	generate: () => ({
		manifest: {
			app: { name: "shop" },
			databases: [],
			apis: [],
			webApps: [],
			buckets: [{ name: "Uploads", file: "uploads.bucket.ts" }],
			caches: [{ name: "Sessions", file: "sessions.cache.ts" }],
		},
	}),
	buildCatalog: () => ({
		fingerprint: "catalog",
		layout: { runtimes: [] },
	}),
}));

it("writes bucket and cache names to the build manifest used by deploy", async () => {
	const root = mkdtempSync(join(tmpdir(), "telos-data-build-"));
	try {
		await build(root);
		expect(readBuildManifest(root)).toMatchObject({
			buckets: [{ name: "Uploads" }],
			caches: [{ name: "Sessions" }],
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
