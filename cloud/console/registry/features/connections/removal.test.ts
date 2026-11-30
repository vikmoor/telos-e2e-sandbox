import { CONSOLE_QUEUES, insertProject, writeConnection } from "telos/platform";
import { useTestApp } from "telos/testing";
import { beforeEach, expect, it } from "vitest";
import { FakeAwsAccess } from "~registry/ports/aws/aws.fake.ts";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import {
	call,
	previewOf,
	readyDatabase,
	SESSION_KEY,
} from "~registry/testing/support.ts";
import { connections } from "./store.ts";

const aws = new FakeAwsAccess();
const host = memoryHost();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { AwsAccess: aws, Host: host },
});
beforeEach(async () => {
	connections.reset();
	for (const record of await connections.list())
		await connections.remove(record.id);
	await host.secrets.unset(
		CONSOLE_QUEUES.project,
		CONSOLE_QUEUES.stage,
		CONSOLE_QUEUES.resourceJobs,
	);
	await host.records.deleteResource("shop", "prod", "database", "Shop");
	await host.records.putConfig("shop", { version: 5, environments: {} });
});

const at = "2026-11-17T00:00:00.000Z";

async function neon(name?: string): Promise<void> {
	await writeConnection(host, {
		id: name ? `neon:${name}` : "neon",
		provider: "neon",
		...(name ? { name } : {}),
		status: "verified",
		createdAt: at,
		credential: { type: "api-key", value: "good-key" },
	});
}

type Refusal = { error: { code: string; message: string; details: string[] } };

const disconnect = (id: string) =>
	call<Refusal>(app, "DELETE", `/connections/${id}`);

/** A verified AWS link named `name`, as the one-click stack leaves it. */
async function linkedAccount(name: string): Promise<void> {
	const created = await call<{ quickCreateUrl: string }>(
		app,
		"POST",
		"/connections/aws",
		{ name, region: "us-west-2" },
	);
	const externalId =
		new URLSearchParams(
			new URL(created.body.quickCreateUrl).hash.split("?")[1],
		).get("param_ExternalId") ?? "";
	aws.acceptExternalIds.add(externalId);
	await call(app, "POST", `/connections/aws:${name}/verify`, {
		accountId: "444444444444",
	});
}

it("refuses to remove a connection a resource instance was made through, until the instance is gone", async () => {
	await neon("work");
	await readyDatabase(host, "shop", "prod", "Shop", {
		provider: { neon: { connection: "work", region: "aws-us-east-2" } },
	});
	const refused = await disconnect("neon:work");
	expect(refused.status).toBe(409);
	expect(refused.body.error.code).toBe("inUse");
	expect(refused.body.error.details).toEqual([
		"shop holds database Shop in prod through neon:work. Delete it first.",
	]);
	expect(refused.body.error.message).toContain("database Shop in prod");
	expect(await connections.get("neon:work")).toBeDefined();

	await host.records.deleteResource("shop", "prod", "database", "Shop");
	expect((await disconnect("neon:work")).status).toBe(200);
	expect(await connections.get("neon:work")).toBeUndefined();
});

it("refuses to remove a connection a configured environment uses, until it picks another", async () => {
	await neon();
	await host.records.putConfig("shop", {
		version: 5,
		environments: {
			prod: {
				provider: { aws: { region: "us-east-1" } },
				dns: { cloudflare: { connection: "cloudflare" } },
			},
			dev: { provider: { aws: { region: "us-east-1" } } },
		},
	});
	await writeConnection(host, {
		id: "cloudflare",
		provider: "cloudflare",
		status: "verified",
		createdAt: at,
		credential: { type: "api-key", value: "token" },
	});
	expect((await disconnect("cloudflare")).body.error.details).toEqual([
		"shop: environment prod uses cloudflare for dns. Pick another connection in its settings first.",
	]);
	// Nothing names Neon: it goes.
	expect((await disconnect("neon")).status).toBe(200);
	await host.records.putConfig("shop", {
		version: 5,
		environments: { prod: { provider: { aws: { region: "us-east-1" } } } },
	});
	expect((await disconnect("cloudflare")).status).toBe(200);
});

it("refuses to remove a connection a queued create will use, until the job is done", async () => {
	await neon();
	const jobs = (status: string) =>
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
					provider: { neon: { connection: "neon", region: "aws-us-east-2" } },
					status,
					createdAt: at,
				},
			]),
		);
	await jobs("queued");
	expect((await disconnect("neon")).body.error.details).toEqual([
		"shop: database Ledger is being created in prod through neon.",
	]);
	await jobs("failed");
	expect((await disconnect("neon")).status).toBe(200);
});

it("never re-points what used a default connection at a named one: removing the default is refused while anything resolves to it", async () => {
	await neon();
	await neon("work");
	// A spec naming no connection reads the provider's default, `neon`, and never `neon:work`.
	await readyDatabase(host, "shop", "prod", "Shop");
	expect((await disconnect("neon")).body.error.details).toEqual([
		"shop holds database Shop in prod through neon. Delete it first.",
	]);
	// The named one has no dependents: it goes, and the default stays where it was.
	expect((await disconnect("neon:work")).status).toBe(200);
	expect(await connections.get("neon")).toBeDefined();
});

it("replaces a connection in use in place, and refuses to remove it even when its record is unusable", async () => {
	await neon("work");
	await readyDatabase(host, "shop", "prod", "Shop", {
		provider: { neon: { connection: "work" } },
	});
	const replaced = await call(app, "POST", "/connections", {
		provider: "neon",
		name: "work",
		value: "good-new",
		replace: true,
	});
	expect(replaced.status).toBe(200);
	expect((await connections.get("neon:work"))?.credential).toEqual({
		type: "api-key",
		value: "good-new",
	});
	// An API key stored where an AWS role belongs: unusable, still depended on.
	await host.secrets.set(
		"telos-console",
		"connections",
		"connection:neon:work",
		JSON.stringify({
			id: "neon:work",
			provider: "neon",
			name: "work",
			status: "verified",
			createdAt: at,
			credential: { type: "assume-role" },
		}),
	);
	expect((await connections.get("neon:work"))?.status).toBe("invalid");
	expect((await disconnect("neon:work")).body.error.code).toBe("inUse");
	// It stays replaceable.
	expect(
		(
			await call(app, "POST", "/connections", {
				provider: "neon",
				name: "work",
				value: "good-again",
				replace: true,
			})
		).status,
	).toBe(200);
	expect((await connections.get("neon:work"))?.status).toBe("verified");
});

it("depends the GitHub connection on every project with a repository", async () => {
	await writeConnection(host, {
		id: "github",
		provider: "github",
		status: "pending",
		createdAt: at,
		credential: { type: "github-app" },
	});
	await insertProject(host, {
		name: "storefront",
		createdAt: at,
		repository: "acme/storefront",
		directory: ".",
	});
	expect((await disconnect("github")).body.error.details).toEqual([
		"storefront reads its repository acme/storefront through github. Remove the project first.",
	]);
});

it("does not tear down a linked account's stack while anything depends on the link, and does once nothing does", async () => {
	await linkedAccount("prod");
	await host.records.putConfig("shop", {
		version: 5,
		environments: {
			prod: { provider: { aws: { region: "us-east-1", connection: "prod" } } },
		},
	});
	await readyDatabase(host, "shop", "prod", "Shop", {
		provider: { aws: { region: "us-east-1", connection: "prod" } },
	});
	const refused = await call<Refusal>(
		app,
		"POST",
		"/connections/aws:prod/teardown",
		{},
	);
	expect(refused.status).toBe(409);
	expect(refused.body.error.details).toEqual([
		"shop holds database Shop in prod through aws:prod. Delete it first.",
		"shop: environment prod uses aws:prod for provider. Pick another connection in its settings first.",
	]);
	// Nothing was deleted in that account, and the link stays.
	expect(aws.deleted).toEqual([]);
	expect(await connections.get("aws:prod")).toBeDefined();
	// Nor is the link simply forgotten.
	expect((await disconnect("aws:prod")).status).toBe(409);

	await host.records.deleteResource("shop", "prod", "database", "Shop");
	await host.records.putConfig("shop", { version: 5, environments: {} });
	aws.deleteOutcome = "deleted";
	const torn = await call<{ outcome: string }>(
		app,
		"POST",
		"/connections/aws:prod/teardown",
		{},
	);
	expect(torn.body.outcome).toBe("deleted");
	expect(await connections.get("aws:prod")).toBeUndefined();
});

it("refuses to remove a connection a preview's kept removal inputs use for its base, until the preview is gone", async () => {
	await writeConnection(host, {
		id: "aws:old",
		provider: "aws",
		name: "old",
		status: "pending",
		createdAt: at,
		credential: {
			type: "assume-role",
			region: "us-east-1",
			roleName: "telos-link-old",
			externalId: "x",
		},
	});
	// The base has moved to another account since; the preview's kept inputs still name the old one.
	const frozen = {
		version: 5,
		environments: {
			dev: {
				provider: { aws: { region: "us-east-1", connection: "old" } },
				branch: "main",
				previews: {},
			},
		},
	};
	await host.secrets.set(
		CONSOLE_QUEUES.project,
		CONSOLE_QUEUES.stage,
		CONSOLE_QUEUES.runs,
		JSON.stringify([
			{
				id: "run-1",
				createdAt: at,
				status: "failed",
				error: "boom",
				finishedAt: at,
				trigger: { kind: "manual" },
				request: {
					project: "shop",
					target: { kind: "preview", name: "pr-5", environment: "dev" },
					action: "deploy",
					origin: "pr",
					source: {
						repository: "acme/shop",
						directory: ".",
						sha: "commit-one",
						branch: "feature",
						number: 5,
					},
					config: frozen,
					settingsRevision: "r",
				},
			},
		]),
	);
	await host.records.putPreview("shop", previewOf({ environment: "dev" }));
	expect((await disconnect("aws:old")).body.error.details).toEqual([
		"shop: preview pr-5 would be removed with settings that use aws:old. Remove the preview first.",
	]);
	await host.records.deletePreview("shop", "pr-5");
	expect((await disconnect("aws:old")).status).toBe(200);
	await host.secrets.unset(
		CONSOLE_QUEUES.project,
		CONSOLE_QUEUES.stage,
		CONSOLE_QUEUES.runs,
	);
});
