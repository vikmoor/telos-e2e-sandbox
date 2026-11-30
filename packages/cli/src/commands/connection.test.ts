import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgetConfig, localHost, overrideConfig } from "@telos/control-plane";
import {
	CONSOLE_QUEUES,
	type Host,
	readConnection,
	writeConnection,
} from "telos/platform";
import { type FixtureRecords, withFixtures } from "telos/platform/fixtures";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connection } from "./connection.ts";

vi.mock("./secret.ts", () => ({ readValue: async () => "new-key" }));
vi.mock("@telos/compiler", () => ({
	generate: () => ({ manifest: { app: { name: "shop" } } }),
}));
vi.mock("@telos/control-plane", async (actual) => ({
	...(await actual<typeof import("@telos/control-plane")>()),
	loadHost: async () => host,
}));

let root: string;
let host: Host & { readonly records: FixtureRecords };
const at = "2026-11-17T00:00:00.000Z";
beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "telos-connection-cli-"));
	host = withFixtures(localHost(root));
	overrideConfig(root, { environments: {}, host });
	vi.spyOn(console, "log").mockImplementation(() => undefined);
	await writeConnection(host, {
		id: "neon:work",
		provider: "neon",
		name: "work",
		status: "connected",
		createdAt: at,
		credential: { type: "api-key", value: "key" },
	});
});
afterEach(() => {
	forgetConfig(root);
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

const run = (...args: string[]) => connection.run({ root, args });

it("refuses to unset a connection an instance was made through, until it is gone", async () => {
	await host.records.putResource("shop", {
		kind: "database",
		name: "Shop",
		owner: { kind: "environment", name: "prod" },
		provider: { neon: { connection: "work" } },
		status: "ready",
		generation: "g1",
		createdAt: at,
		updatedAt: at,
	});
	await expect(run("unset", "neon:work")).rejects.toThrow(
		"shop holds database Shop in prod through neon:work. Delete it first.",
	);
	expect(await readConnection(host, "neon:work")).toBeDefined();
	// Setting it again replaces its key in place.
	await run("set", "neon:work");
	expect((await readConnection(host, "neon:work"))?.credential).toEqual({
		type: "api-key",
		value: "new-key",
	});
	await host.records.deleteResource("shop", "prod", "database", "Shop");
	await run("unset", "neon:work");
	expect(await readConnection(host, "neon:work")).toBeUndefined();
});

it("refuses to unset a connection a configured environment uses", async () => {
	await host.records.putConfig("shop", {
		version: 5,
		environments: {
			prod: {
				provider: { aws: { region: "us-east-1" } },
				services: { runtimes: { Reports: { aws: {} } } },
				dns: { cloudflare: {} },
			},
		},
	});
	await host.records.putConfig("data", {
		version: 5,
		environments: {
			dev: {
				provider: { aws: {} },
				dns: { cloudflare: { connection: "neon:work" } },
			},
		},
	} as never);
	await expect(run("unset", "neon:work")).rejects.toThrow(
		"data: environment dev uses neon:work for dns.",
	);
	await host.records.putConfig("data", { version: 5, environments: {} });
	await run("unset", "neon:work");
	expect(await readConnection(host, "neon:work")).toBeUndefined();
});

it("refuses to unset a connection a create the console queued will use, until it finishes", async () => {
	const queue = (status: string) =>
		host.secrets.set(
			CONSOLE_QUEUES.project,
			CONSOLE_QUEUES.stage,
			CONSOLE_QUEUES.resourceJobs,
			JSON.stringify([
				{
					id: "job-1",
					project: "shop",
					owner: { kind: "environment", name: "prod" },
					kind: "database",
					name: "Ledger",
					action: "create",
					provider: { neon: { connection: "work" } },
					status,
					createdAt: at,
				},
			]),
		);
	await queue("running");
	await expect(run("unset", "neon:work")).rejects.toThrow(
		"shop: database Ledger is being created in prod through neon:work.",
	);
	await queue("succeeded");
	await run("unset", "neon:work");
	expect(await readConnection(host, "neon:work")).toBeUndefined();
});

it("refuses to unset the default connection what names none resolves to, though a named one exists", async () => {
	await writeConnection(host, {
		id: "neon",
		provider: "neon",
		status: "connected",
		createdAt: at,
		credential: { type: "api-key", value: "key" },
	});
	await host.records.putResource("shop", {
		kind: "database",
		name: "Shop",
		owner: { kind: "environment", name: "prod" },
		provider: { neon: { region: "aws-us-east-2" } },
		status: "ready",
		generation: "g1",
		createdAt: at,
		updatedAt: at,
	});
	await expect(run("unset", "neon")).rejects.toThrow(
		"shop holds database Shop in prod through neon.",
	);
	await run("unset", "neon:work");
	expect(await readConnection(host, "neon")).toBeDefined();
});
