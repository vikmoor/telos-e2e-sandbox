import type { ApplicationCatalog } from "@telos/compiler";
import { CONSOLE_QUEUES, type ConfigDocument } from "telos/platform";
import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import {
	catalogOf,
	readyDatabase,
	SESSION_KEY,
} from "~registry/testing/support.ts";
import { enqueueResourceJob, failResourceJobByOperator } from "./jobs.ts";
import { deploymentProblems, readinessIssues } from "./readiness.ts";

const host = memoryHost();
useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { Host: host },
});

const config: ConfigDocument = {
	version: 5,
	environments: {
		dev: { provider: { aws: { region: "us-east-2" } }, previews: {} },
	},
};
const catalog = {
	...catalogOf(),
	layout: {
		kind: "monolith",
		runtimes: [{ name: "application", modules: [] }],
	},
} as unknown as ApplicationCatalog;
const pr4 = { kind: "preview", name: "pr-4", environment: "dev" } as const;

it("checks a preview's database as its deploy will use it: the shared instance its record names", async () => {
	await host.records.putPreview("shop", {
		name: "pr-4",
		environment: "dev",
		origin: "manual",
		createdAt: "2026-11-17T00:00:00.000Z",
		expiresAt: "2026-12-17T00:00:00.000Z",
		resources: [
			{
				kind: "database",
				name: "Shop",
				use: "share",
				instance: {
					kind: "database",
					name: "Shop",
					owner: { kind: "environment", name: "dev" },
				},
			},
		],
	});
	// A ready instance of its own, left from before, answers nothing: the record says it shares.
	await readyDatabase(host, "shop", "pr-4", "Shop", {
		owner: pr4,
	});
	await readyDatabase(host, "shop", "dev", "Shop", {
		status: "provisioning",
		claim: { id: "job-1", at: "2026-09-01T09:00:00.000Z", by: "job" },
	});
	expect(await deploymentProblems("shop", pr4, config, catalog)).toEqual([
		"Database resource Shop is not ready (provisioning).",
	]);
	await readyDatabase(host, "shop", "dev", "Shop", {
		status: "failed",
		during: "destroy",
		error: "busy",
	});
	expect(await deploymentProblems("shop", pr4, config, catalog)).toEqual([
		"Database resource Shop could not be deleted from dev, so it does not answer deploys. Delete it again, or bind the name to another resource.",
	]);
	await readyDatabase(host, "shop", "dev", "Shop");
	expect(await deploymentProblems("shop", pr4, config, catalog)).toEqual([]);
});

it("refuses two declared databases answered by one resource", async () => {
	const two = {
		...catalog,
		databases: [
			...catalog.databases,
			{ name: "Reports", module: "shop", migrations: [], fingerprint: "d2" },
		],
	} as ApplicationCatalog;
	const bound: ConfigDocument = {
		version: 5,
		environments: {
			dev: {
				provider: { aws: { region: "us-east-2" } },
				bindings: { databases: { Reports: "Shop" } },
			},
		},
	};
	await readyDatabase(host, "shop", "dev", "Shop");
	expect(
		await deploymentProblems(
			"shop",
			{ kind: "environment", name: "dev" },
			bound,
			two,
		),
	).toEqual([
		'Environment "dev": the database Shop would answer Shop and Reports. A database answers one declared name: bind all but one of them to another database.',
	]);
});

/** Shop bound to `resource` in dev. */
const boundTo = (resource: string): ConfigDocument => ({
	version: 5,
	environments: {
		dev: {
			provider: { aws: { region: "us-east-2" } },
			bindings: { databases: { Shop: resource } },
		},
	},
});
const dev = { kind: "environment", name: "dev" } as const;
const neon = { neon: { region: "aws-us-east-1", connection: "neon" } };

/** Change one stored resource job's fields, as the worker would have left it. */
async function storeJob(id: string, fields: Record<string, unknown>) {
	const raw = await host.secrets.get(
		CONSOLE_QUEUES.project,
		CONSOLE_QUEUES.stage,
		CONSOLE_QUEUES.resourceJobs,
	);
	await host.secrets.set(
		CONSOLE_QUEUES.project,
		CONSOLE_QUEUES.stage,
		CONSOLE_QUEUES.resourceJobs,
		JSON.stringify(
			(JSON.parse(raw ?? "[]") as Record<string, unknown>[]).map((job) =>
				job.id === id ? { ...job, ...fields } : job,
			),
		),
	);
}

it("says a database being created is waited for, and a deploy that started says it was still being created", async () => {
	await enqueueResourceJob({
		project: "shop",
		kind: "database",
		name: "Fresh",
		owner: dev,
		action: "create",
		provider: neon,
	});
	expect(
		await readinessIssues("shop", dev, boundTo("Fresh"), catalog),
	).toMatchObject([
		{
			kind: "creating",
			waits: true,
			message:
				"Database resource Fresh (bound to Shop) is still being created; a deploy waits for it.",
		},
	]);
	// The run's own check, once it has started: it waits for nothing any more.
	expect(
		await deploymentProblems("shop", dev, boundTo("Fresh"), catalog),
	).toEqual([
		"Database resource Fresh (bound to Shop) was still being created when this deploy started; deploy again once it is ready.",
	]);
});

it("says a database to be deleted once created is being created and then deleted, which Keep it resolves", async () => {
	const create = await enqueueResourceJob({
		project: "shop",
		kind: "database",
		name: "Doomed",
		owner: dev,
		action: "create",
		provider: neon,
	});
	await storeJob(create?.id ?? "", {
		status: "running",
		startedAt: "2026-11-20T00:00:00.000Z",
		buildId: "build-doomed",
	});
	const destroy = await enqueueResourceJob({
		project: "shop",
		kind: "database",
		name: "Doomed",
		owner: dev,
		action: "destroy",
		afterCreate: true,
	});
	expect(destroy).toBeDefined();
	expect(
		await readinessIssues("shop", dev, boundTo("Doomed"), catalog),
	).toEqual([
		{
			kind: "deleting",
			waits: false,
			subject: "Doomed",
			declared: "Shop",
			message:
				"Database resource Doomed (bound to Shop) is being created and then deleted: a delete is queued behind its create. Keep it, or bind the name to another database.",
		},
	]);
	// Kept (the waiting delete cancelled): it is being created again, and waited for.
	await failResourceJobByOperator("shop", destroy?.id ?? "");
	expect(
		await readinessIssues("shop", dev, boundTo("Doomed"), catalog),
	).toMatchObject([{ kind: "creating", waits: true }]);
});

it("says a database whose create was cancelled before doing anything is missing, not that it could not be created", async () => {
	const create = await enqueueResourceJob({
		project: "shop",
		kind: "database",
		name: "Cancelled",
		owner: dev,
		action: "create",
		provider: neon,
	});
	await failResourceJobByOperator("shop", create?.id ?? "");
	expect(
		await readinessIssues("shop", dev, boundTo("Cancelled"), catalog),
	).toMatchObject([
		{
			kind: "missing",
			waits: false,
			message:
				"Create database resource Cancelled (bound to Shop) before deploying.",
		},
	]);
	// One whose create did run and fail could not be created.
	const again = await enqueueResourceJob({
		project: "shop",
		kind: "database",
		name: "Cancelled",
		owner: dev,
		action: "create",
		provider: neon,
	});
	await storeJob(again?.id ?? "", {
		status: "failed",
		startedAt: "2026-11-20T00:00:00.000Z",
		buildId: "build-cancelled",
		finishedAt: "2026-11-20T00:01:00.000Z",
		error: "quota exceeded",
	});
	expect(
		await readinessIssues("shop", dev, boundTo("Cancelled"), catalog),
	).toMatchObject([{ kind: "create-failed", waits: false }]);
});

it("waits for other work that holds deploys on a database that is not ready, as the worker does", async () => {
	await readyDatabase(host, "shop", "dev", "Swapping", {
		status: "provisioning",
		claim: { id: "elsewhere", at: "2026-09-01T09:00:00.000Z", by: "job" },
	});
	const replace = await enqueueResourceJob({
		project: "shop",
		kind: "database",
		name: "Swapping",
		owner: dev,
		action: "replace",
		input: "sealed",
	});
	// Queued, a replace does not hold deploys: a deploy queued now runs first, and finds it not ready.
	expect(
		await readinessIssues("shop", dev, boundTo("Swapping"), catalog),
	).toMatchObject([
		{
			kind: "creating",
			waits: false,
			message:
				"Database resource Swapping (bound to Shop) is not ready (provisioning).",
		},
	]);
	// Running, it holds every deploy of the project: a deploy waits for it, and is not refused.
	await storeJob(replace?.id ?? "", {
		status: "running",
		startedAt: "2026-11-20T00:00:00.000Z",
	});
	expect(
		await readinessIssues("shop", dev, boundTo("Swapping"), catalog),
	).toMatchObject([
		{
			kind: "creating",
			waits: true,
			message:
				"Database resource Swapping (bound to Shop) is being worked on; a deploy waits for it.",
		},
	]);
	expect(
		await deploymentProblems("shop", dev, boundTo("Swapping"), catalog),
	).toEqual([
		"Database resource Swapping (bound to Shop) was being worked on when this deploy started; deploy again once that work ends.",
	]);
});
