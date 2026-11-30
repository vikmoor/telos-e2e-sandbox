import { putStoredReceipt } from "telos/platform/fixtures";
import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import {
	catalogOf,
	receiptOf,
	SESSION_KEY,
} from "~registry/testing/support.ts";
import { readHistory } from "../deploys/history.ts";
import { saveProject } from "../projects/projects.ts";
import { migrateWorkspace } from "./migrations.ts";

const host = memoryHost();
useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { Host: host },
});

it("preserves in-flight snapshots, archives historical receipts, and migrates only once", async () => {
	await saveProject({ name: "shop", repository: "acme/shop" });
	await host.records.putCatalog("shop", "fp-1", catalogOf());
	await putStoredReceipt(host.records, "shop", receiptOf());
	const oldConfig = {
		version: 1,
		stages: {
			dev: { provider: { aws: { region: "us-east-2" } }, branch: "main" },
		},
	};
	await host.records.putConfig(
		"shop",
		oldConfig as unknown as Parameters<typeof host.records.putConfig>[1],
	);
	const running = {
		id: "running",
		status: "running",
		startedAt: "t",
		buildId: "build",
		createdAt: "t",
		trigger: { kind: "manual" },
		request: {
			project: "shop",
			action: "deploy",
			origin: "manual",
			target: { kind: "environment", name: "dev" },
			config: { frozen: true },
			settingsRevision: "original",
			source: { repository: "acme/shop", directory: ".", sha: "original" },
		},
	};
	const raw = JSON.stringify([running]);
	await host.secrets.set("telos-console", "deploys", "RunsV2", raw);
	await migrateWorkspace();
	expect(await host.secrets.get("telos-console", "deploys", "RunsV3")).toBe(
		raw,
	);
	expect(await host.secrets.get("telos-console", "deploys", "RunsV2")).toBe(
		raw,
	);
	expect(
		JSON.parse(
			(await host.secrets.get("telos-console", "migrations", "config:shop")) ??
				"null",
		),
	).toEqual(oldConfig);
	expect((await host.records.getConfig("shop"))?.version).toBe(5);
	expect(await readHistory("shop")).toHaveLength(1);
	const canonical = JSON.stringify([{ ...running, status: "succeeded" }]);
	await host.secrets.set("telos-console", "deploys", "RunsV3", canonical);
	await migrateWorkspace();
	expect(await host.secrets.get("telos-console", "deploys", "RunsV3")).toBe(
		canonical,
	);
	expect(await readHistory("shop")).toHaveLength(1);
});

it("upgrades a version 3 document on a workspace already migrated, dropping database placements and keeping a backup", async () => {
	await saveProject({ name: "shop", repository: "acme/shop" });
	await host.secrets.set("telos-console", "migrations", "model-v4", "t");
	const stored = {
		version: 3,
		environments: {
			dev: {
				provider: { aws: { region: "us-east-2" } },
				resources: {
					databases: { Shop: { neon: { region: "aws-us-east-2" } } },
					webApps: { Shop: { aws: { region: "us-east-1" } } },
				},
				bindings: { databases: { Shop: "Orders" } },
				branch: "main",
			},
		},
	};
	await host.records.putConfig(
		"shop",
		stored as unknown as Parameters<typeof host.records.putConfig>[1],
	);
	await migrateWorkspace();
	expect(await host.records.getConfig("shop")).toEqual({
		version: 5,
		environments: {
			dev: {
				provider: { aws: { region: "us-east-2" } },
				services: { webApps: { Shop: { aws: { region: "us-east-1" } } } },
				bindings: { databases: { Shop: "Orders" } },
				branch: "main",
			},
		},
	});
	const backups = await host.secrets.list("telos-console", "migrations");
	const kept = await Promise.all(
		backups
			.filter((key) => key.startsWith("config:shop"))
			.map(async (key) =>
				JSON.parse(
					(await host.secrets.get("telos-console", "migrations", key)) ??
						"null",
				),
			),
	);
	expect(kept).toContainEqual(stored);
	// Nothing left to do: the document is not rewritten again.
	const current = await host.records.getConfig("shop");
	await migrateWorkspace();
	expect(await host.records.getConfig("shop")).toEqual(current);
});
