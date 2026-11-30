import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { putStoredReceipt, withFixtures } from "telos/platform/fixtures";
import { afterEach, beforeEach, expect, it } from "vitest";
import { localHost as hostAt } from "./local-host.ts";

/** The local host, with the writes tests set records up with. */
const localHost = (root: string) => withFixtures(hostAt(root));

import { instanceConsumers } from "./ownership.ts";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "telos-ownership-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("counts no instance as used by a database the stage's own provider realized", async () => {
	const host = localHost(root);
	const dev = { kind: "environment", name: "dev" } as const;
	await putStoredReceipt(host.records, "shop", {
		version: 1,
		application: "shop",
		stage: "dev",
		target: dev,
		provider: "local",
		deployedAt: "2026-11-17T00:00:00.000Z",
		catalogFingerprint: "cat",
		runtimes: [],
		databases: [
			{
				name: "Shop",
				applied: [],
				provider: "local",
				resource: "Shop",
				realizedBy: "stage",
			},
		],
		webApps: [],
	});
	expect(
		await instanceConsumers(host, "shop", {
			kind: "database",
			name: "Shop",
			owner: dev,
		}),
	).toEqual([]);
});

it("resolves the connection a spec takes its credential from as a deploy does, a default only by its own id", async () => {
	const { specConnection } = await import("telos/platform");
	expect(specConnection({ neon: { connection: "work" } })).toBe("neon:work");
	expect(specConnection({ neon: { connection: "neon:work" } })).toBe(
		"neon:work",
	);
	// No connection named: the provider's old stage secret, which falls back to its default connection.
	expect(specConnection({ neon: { region: "aws-us-east-2" } })).toBe("neon");
	expect(specConnection({ cloudflare: {} })).toBe("cloudflare");
	expect(specConnection({ neon: { apiKeySecret: "NeonApiKeyWork" } })).toBe(
		"neon:work",
	);
	expect(specConnection({ neon: { apiKeySecret: "MyOwnKey" } })).toBe(
		undefined,
	);
	// AWS with no link is the workspace's own account; an old document named the link `account`.
	expect(specConnection({ aws: { region: "us-east-1" } })).toBe(undefined);
	expect(specConnection({ aws: { account: "prod" } })).toBe("aws:prod");
	expect(specConnection({ route53: { connection: "prod" } })).toBe("aws:prod");
	expect(specConnection({ external: {} })).toBe(undefined);
	expect(specConnection({ local: {} })).toBe(undefined);
	expect(specConnection({ neon: {}, aws: {} })).toBe(undefined);
});

it("finds what depends on a connection in every stored document shape, and in the console's queues", async () => {
	const { connectionRemovalProblems } = await import("./ownership.ts");
	const host = localHost(root);
	// A version 4 document lists services under `resources`; its database placements are dropped on read.
	await host.records.putConfig("old", {
		version: 4,
		environments: {
			prod: {
				provider: { aws: { region: "us-east-1" } },
				resources: {
					runtimes: { Reports: { aws: { connection: "data" } } },
					databases: { Shop: { neon: { connection: "data" } } },
				},
			},
		},
	} as never);
	expect(await connectionRemovalProblems(host, "aws:data")).toEqual([
		"old: environment prod uses aws:data for resources.runtimes.Reports. Pick another connection in its settings first.",
	]);
	expect(await connectionRemovalProblems(host, "neon:data")).toEqual([]);
	// An instance placed with no connection depends on the default one.
	await host.records.putConfig("old", { version: 5, environments: {} });
	await host.records.putResource("old", {
		kind: "database",
		name: "Shop",
		owner: { kind: "environment", name: "prod" },
		provider: { neon: {} },
		status: "ready",
		generation: "g1",
		createdAt: "2026-11-17T00:00:00.000Z",
		updatedAt: "2026-11-17T00:00:00.000Z",
	});
	expect(await connectionRemovalProblems(host, "neon")).toEqual([
		"old holds database Shop in prod through neon. Delete it first.",
	]);
	await host.records.deleteResource("old", "prod", "database", "Shop");
	// A deploy in flight whose frozen settings for its target's environment name it.
	const { CONSOLE_QUEUES } = await import("telos/platform");
	await host.secrets.set(
		CONSOLE_QUEUES.project,
		CONSOLE_QUEUES.stage,
		CONSOLE_QUEUES.runs,
		JSON.stringify([
			{
				id: "run-1",
				status: "queued",
				request: {
					project: "old",
					target: { kind: "preview", name: "pr-1", environment: "dev" },
					config: {
						version: 5,
						environments: {
							dev: { provider: { aws: { connection: "data" } } },
							prod: { provider: { aws: { connection: "other" } } },
						},
					},
				},
			},
		]),
	);
	expect(await connectionRemovalProblems(host, "aws:data")).toEqual([
		"old: a deploy of pr-1 is queued or running with aws:data (provider).",
	]);
	expect(await connectionRemovalProblems(host, "aws:other")).toEqual([]);
});
