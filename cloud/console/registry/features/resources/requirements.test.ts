import { REQUIREMENTS_STAGE, WORKER_PROTOCOL } from "telos/platform";
import { useTestApp } from "telos/testing";
import { beforeEach, expect, it, vi } from "vitest";
import { FakeExecutor } from "~registry/ports/executor/executor.fake.ts";
import { FakeGitHub } from "~registry/ports/github/github.fake.ts";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import {
	buildOf,
	call,
	catalogOf,
	readyDatabase,
	SESSION_KEY,
	savedConfig,
	seedInspection,
} from "~registry/testing/support.ts";
import { documentRevision } from "../config/settings.ts";
import { connections, githubStore } from "../connections/store.ts";
import { listRuns, refreshRuns } from "../deploys/runs.ts";
import { saveProject } from "../projects/projects.ts";
import {
	enqueueResourceJob,
	listResourceJobs,
	refreshResourceJobs,
} from "./jobs.ts";
import {
	environmentSource,
	readInspection,
	refreshInspections,
} from "./requirements.ts";

const host = memoryHost();
const gh = new FakeGitHub();
const runner = new FakeExecutor();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { Host: host, GitHub: gh, Executor: runner },
});
const path = "/projects/shop/environments/dev/requirements";
beforeEach(async () => {
	Object.assign(host, memoryHost());
	Object.assign(gh, new FakeGitHub());
	Object.assign(runner, new FakeExecutor());
	await call(app, "POST", "/github/complete", { code: "good-code" });
	await githubStore.saveInstallation({ id: 77, account: "acme", at: "now" });
	await saveProject({
		name: "shop",
		repository: "acme/shop",
		directory: "examples/shop",
	});
	await host.records.putConfig("shop", {
		version: 5,
		environments: {
			dev: { branch: "main", provider: { aws: { region: "us-east-2" } } },
			staging: {
				branch: "staging",
				provider: { aws: { region: "us-east-2" } },
			},
		},
	});
});

it("reads the requirements of an exact commit before any deployment and exposes resources and missing secrets", async () => {
	expect((await call(app, "GET", path)).body).toMatchObject({
		ready: false,
		inspection: null,
	});
	expect(runner.starts).toHaveLength(0);
	expect((await call(app, "POST", path, {})).status).toBe(200);
	expect(runner.starts).toHaveLength(0);
	await refreshInspections();
	expect(runner.starts[0]).toMatchObject({
		command: "catalog --record",
		snapshot: { sha: "head-of-main", config: { environments: {} } },
	});
	const source = await environmentSource("shop", {
		kind: "environment",
		name: "dev",
	});
	if (!source) throw new Error("source missing");
	const job = await readInspection(source);
	const build = buildOf(job);
	if (!job) throw new Error("job missing");
	const catalog = {
		...catalogOf({ secrets: ["WebhookUrl"] }),
		layout: {
			kind: "monolith",
			runtimes: [{ name: "application", modules: [] }],
		},
	};
	await host.secrets.set(
		"shop",
		REQUIREMENTS_STAGE,
		job.id,
		JSON.stringify({ sha: source.sha, catalog, protocol: WORKER_PROTOCOL }),
	);
	runner.finish(build, { status: "succeeded" });
	await refreshInspections();
	expect((await call(app, "GET", path)).body).toMatchObject({
		ready: false,
		problems: [
			"Create database resource Shop before deploying.",
			"Set required secret WebhookUrl.",
		],
	});
	await host.secrets.set("shop", "dev", "WebhookUrl", "secret");
	// The declared database needs a ready resource behind it, in this environment.
	await readyDatabase(host, "shop", "staging", "Shop");
	expect((await call(app, "GET", path)).body).toMatchObject({
		ready: false,
		problems: ["Create database resource Shop before deploying."],
	});
	await readyDatabase(host, "shop", "dev", "Shop", {
		status: "failed",
		during: "provision",
		error: "quota",
	});
	expect((await call(app, "GET", path)).body).toMatchObject({
		ready: false,
		problems: [
			"Database resource Shop could not be created. Retry it, or bind the name to another database.",
		],
	});
	await readyDatabase(host, "shop", "dev", "Shop");
	expect((await call(app, "GET", path)).body).toMatchObject({ ready: true });
	expect(
		(await call(app, "GET", "/projects/shop/declared?environment=dev")).body,
	).toMatchObject({
		declared: { runtimes: ["application"], databases: ["Shop"] },
	});
	expect(await host.records.listReceipts("shop")).toEqual([]);
});

it("never borrows another branch's inventory and invalidates the requirements when the branch moves", async () => {
	const dev = await environmentSource("shop", {
		kind: "environment",
		name: "dev",
	});
	if (!dev) throw new Error("source missing");
	await seedInspection(
		host,
		dev,
		catalogOf({
			databases: [{ name: "MainOnly", migrations: [], fingerprint: "main" }],
		}),
	);
	const staging = await environmentSource("shop", {
		kind: "environment",
		name: "staging",
	});
	if (!staging) throw new Error("source missing");
	await seedInspection(
		host,
		staging,
		catalogOf({
			databases: [
				{ name: "StagingOnly", migrations: [], fingerprint: "staging" },
			],
		}),
	);
	expect(
		(await call(app, "GET", "/projects/shop/declared?environment=dev")).body,
	).toMatchObject({ declared: { databases: ["MainOnly"] } });

	const config = await savedConfig(host, "shop");
	if (!config?.environments.staging) throw new Error("config missing");
	const branchConfig = {
		...config,
		environments: {
			...config.environments,
			staging: {
				...config.environments.staging,
				bindings: { databases: { StagingOnly: "Warehouse" } },
			},
		},
	};
	await host.records.putConfig("shop", branchConfig);
	// Each environment's bindings are checked against its own inventory: staging's name is unknown to dev, and dev's edit still saves.
	await readyDatabase(host, "shop", "dev", "Main");
	expect(
		(
			await call(app, "PUT", "/projects/shop/environments/dev/bindings", {
				databases: { StagingOnly: "Main" },
				revision: documentRevision(branchConfig),
			})
		).status,
	).toBe(422);
	expect(
		(
			await call(app, "PUT", "/projects/shop/environments/dev/bindings", {
				databases: { MainOnly: "Main" },
				revision: documentRevision(branchConfig),
			})
		).status,
	).toBe(200);
	expect((await savedConfig(host, "shop"))?.environments).toMatchObject({
		dev: { bindings: { databases: { MainOnly: "Main" } } },
		staging: { bindings: { databases: { StagingOnly: "Warehouse" } } },
	});
	gh.heads["acme/shop:main"] = "new-commit";
	expect((await call(app, "GET", path)).body).toMatchObject({
		ready: false,
		catalog: null,
	});
	expect(
		(await call(app, "GET", "/projects/shop/declared?environment=dev")).body,
	).toEqual({ declared: null });
	expect(
		(await call(app, "GET", "/projects/shop/declared?environment=staging"))
			.body,
	).toMatchObject({ declared: { databases: ["StagingOnly"] } });
});

it("rejects a mismatched requirements result and retries with a new execution identity", async () => {
	await call(app, "POST", path, {});
	await refreshInspections();
	const source = await environmentSource("shop", {
		kind: "environment",
		name: "dev",
	});
	if (!source) throw new Error("source missing");
	const job = await readInspection(source);
	const build = buildOf(job);
	if (!job) throw new Error("job missing");
	await host.secrets.set(
		"shop",
		REQUIREMENTS_STAGE,
		job.id,
		JSON.stringify({ sha: "wrong", catalog: catalogOf() }),
	);
	runner.finish(build, { status: "succeeded" });
	await refreshInspections();
	expect((await call(app, "GET", path)).body).toMatchObject({
		ready: false,
		inspection: { status: "failed" },
	});

	await call(app, "POST", "/projects/shop/environments/dev/deploy", {});
	await refreshRuns();
	const failed = (await listRuns())[0];
	expect(failed).toMatchObject({ status: "failed", phase: "requirements" });
	expect(
		(await call(app, "POST", `/projects/shop/deploys/${failed?.id}/retry`, {}))
			.status,
	).toBe(200);
	expect((await readInspection(source))?.status).toBe("queued");
	await refreshInspections();
	expect(runner.starts).toHaveLength(2);
	expect(runner.starts[0]?.job).not.toBe(runner.starts[1]?.job);
});

it("refuses a deploy while the commit's requirements are read and not met, so no run is queued to fail", async () => {
	const source = await environmentSource("shop", {
		kind: "environment",
		name: "dev",
	});
	if (!source) throw new Error("source missing");
	await seedInspection(host, source, catalogOf());
	await readyDatabase(host, "shop", "dev", "Shop", {
		status: "provisioning",
		claim: { id: "job-1", at: "2026-09-01T09:00:00.000Z", by: "job" },
	});
	const refused = await call<{ error: { code: string; message: string } }>(
		app,
		"POST",
		"/projects/shop/environments/dev/deploy",
		{},
	);
	expect(refused.status).toBe(409);
	expect(refused.body.error).toEqual({
		code: "notReady",
		message:
			"dev is not ready to deploy: Database resource Shop is not ready (provisioning).",
	});
	expect(await listRuns()).toEqual([]);
	await readyDatabase(host, "shop", "dev", "Shop");
	expect(
		(await call(app, "POST", "/projects/shop/environments/dev/deploy", {}))
			.status,
	).toBe(200);
	expect(await listRuns()).toHaveLength(1);
});

it("accepts a deploy while the console's own job creates a database it needs: the run waits for the job, then starts", async () => {
	const source = await environmentSource("shop", {
		kind: "environment",
		name: "dev",
	});
	if (!source) throw new Error("source missing");
	await seedInspection(host, source, catalogOf());
	const dev = { kind: "environment", name: "dev" } as const;
	const job = await enqueueResourceJob({
		project: "shop",
		kind: "database",
		name: "Shop",
		owner: dev,
		action: "create",
		provider: { neon: { region: "aws-us-east-2", connection: "neon" } },
	});
	// Readiness says what it waits for, and that it is waited for.
	const read = await call<{ ready: boolean; issues: unknown[] }>(
		app,
		"GET",
		path,
	);
	expect(read.body.ready).toBe(false);
	expect(read.body.issues).toEqual([
		{
			kind: "creating",
			message:
				"Database resource Shop is still being created; a deploy waits for it.",
			subject: "Shop",
			declared: null,
			waits: true,
		},
	]);
	const accepted = await call(
		app,
		"POST",
		"/projects/shop/environments/dev/deploy",
		{},
	);
	expect(accepted.status).toBe(200);
	// Queued beside the job, it is not started, whether the job is queued or running.
	await refreshRuns();
	expect((await listRuns())[0]).toMatchObject({ status: "queued" });
	await refreshResourceJobs(new Set());
	const started = (await listResourceJobs()).find((j) => j.id === job?.id);
	expect(started).toMatchObject({ status: "running" });
	await refreshRuns();
	expect((await listRuns())[0]).toMatchObject({ status: "queued" });
	// The job ends with the database made: the deploy starts, its requirements met.
	await readyDatabase(host, "shop", "dev", "Shop");
	runner.finish(buildOf(started), { status: "succeeded" });
	await refreshResourceJobs(new Set());
	await refreshRuns();
	const run = (await listRuns())[0];
	expect(run).toMatchObject({ status: "running" });
	expect(run && "error" in run ? run.error : undefined).toBeUndefined();
	expect(runner.starts.some((start) => start.job === run?.id)).toBe(true);
});

it("says a database whose create failed is being created again once a retry is queued or running: the job supersedes the failure", async () => {
	const source = await environmentSource("shop", {
		kind: "environment",
		name: "dev",
	});
	if (!source) throw new Error("source missing");
	await seedInspection(host, source, catalogOf());
	await readyDatabase(host, "shop", "dev", "Shop", {
		status: "failed",
		during: "provision",
		error: "quota exceeded",
	});
	const failed = await call<{ issues: { kind: string }[] }>(app, "GET", path);
	expect(failed.body.issues.map((i) => i.kind)).toEqual(["create-failed"]);
	const job = await enqueueResourceJob({
		project: "shop",
		kind: "database",
		name: "Shop",
		owner: { kind: "environment", name: "dev" },
		action: "create",
		provider: { neon: { region: "aws-us-east-2", connection: "neon" } },
	});
	const expected = {
		kind: "creating",
		message:
			"Database resource Shop is still being created; a deploy waits for it.",
		subject: "Shop",
		declared: null,
		waits: true,
	};
	// Queued: never "could not be created" while the job that retries it is named in `waitsFor`.
	const queued = await call<{
		issues: unknown[];
		waitsFor: { name: string }[];
	}>(app, "GET", path);
	expect(queued.body.issues).toEqual([expected]);
	expect(queued.body.waitsFor.map((w) => w.name)).toEqual(["Shop"]);
	// Running: the same.
	await refreshResourceJobs(new Set());
	expect(
		(await listResourceJobs()).find((j) => j.id === job?.id),
	).toMatchObject({ status: "running" });
	const running = await call<{ issues: unknown[] }>(app, "GET", path);
	expect(running.body.issues).toEqual([expected]);
	// The retry fails too: the failure is said again.
	const started = (await listResourceJobs()).find((j) => j.id === job?.id);
	runner.finish(buildOf(started), { status: "failed", error: "again" });
	await refreshResourceJobs(new Set());
	const again = await call<{ issues: { kind: string }[] }>(app, "GET", path);
	expect(again.body.issues.map((i) => i.kind)).toEqual(["create-failed"]);
});

it("names everything a deploy asked for now would wait for, by the worker's rule: the project's resource work anywhere, kept current", async () => {
	const source = await environmentSource("shop", {
		kind: "environment",
		name: "dev",
	});
	if (!source) throw new Error("source missing");
	await seedInspection(host, source, catalogOf());
	await readyDatabase(host, "shop", "dev", "Shop");
	const provider = { neon: { region: "aws-us-east-2", connection: "neon" } };
	// Nothing in flight: nothing to wait for.
	const before = await call<{ waitsFor: unknown[] }>(app, "GET", path);
	expect(before.body.waitsFor).toEqual([]);
	// A database dev does not use, and one in staging: a deploy of dev waits for both all the same.
	const orders = await enqueueResourceJob({
		project: "shop",
		kind: "database",
		name: "Orders",
		owner: { kind: "environment", name: "dev" },
		action: "create",
		provider,
	});
	await enqueueResourceJob({
		project: "shop",
		kind: "database",
		name: "Ledger",
		owner: { kind: "environment", name: "staging" },
		action: "create",
		provider,
	});
	const read = await call<{ ready: boolean; waitsFor: unknown[] }>(
		app,
		"GET",
		path,
	);
	expect(read.body.ready).toBe(true);
	expect(read.body.waitsFor).toEqual([
		{ name: "Orders", action: "create", stage: "dev" },
		{ name: "Ledger", action: "create", stage: "staging" },
	]);
	// One ends: it is no longer named.
	await refreshResourceJobs(new Set());
	const started = (await listResourceJobs()).find((j) => j.id === orders?.id);
	runner.finish(buildOf(started), { status: "succeeded" });
	await refreshResourceJobs(new Set());
	const after = await call<{ waitsFor: { name: string }[] }>(app, "GET", path);
	expect(after.body.waitsFor.map((w) => w.name)).not.toContain("Orders");
});

it("asks once for a deploy asked for twice: the same commit and settings already queued is that deploy", async () => {
	const first = await call<{ deploy: { id: string } }>(
		app,
		"POST",
		"/projects/shop/environments/dev/deploy",
		{},
	);
	const second = await call<{ deploy: { id: string } }>(
		app,
		"POST",
		"/projects/shop/environments/dev/deploy",
		{},
	);
	expect(second.status).toBe(200);
	expect(second.body.deploy.id).toBe(first.body.deploy.id);
	expect(await listRuns()).toHaveLength(1);
	// Another environment, or the same one at another commit, is another deploy.
	await call(app, "POST", "/projects/shop/environments/staging/deploy", {});
	gh.heads["acme/shop:main"] = "another-commit";
	await call(app, "POST", "/projects/shop/environments/dev/deploy", {});
	expect(await listRuns()).toHaveLength(3);
});

it("refuses a deploy that names a database being deleted, saying so", async () => {
	const source = await environmentSource("shop", {
		kind: "environment",
		name: "dev",
	});
	if (!source) throw new Error("source missing");
	await seedInspection(host, source, catalogOf());
	await readyDatabase(host, "shop", "dev", "Shop");
	await enqueueResourceJob({
		project: "shop",
		kind: "database",
		name: "Shop",
		owner: { kind: "environment", name: "dev" },
		action: "destroy",
	});
	const refused = await call<{ error: { message: string } }>(
		app,
		"POST",
		"/projects/shop/environments/dev/deploy",
		{},
	);
	expect(refused.status).toBe(409);
	expect(refused.body.error.message).toBe(
		"dev is not ready to deploy: Database resource Shop is being deleted.",
	);
	expect(await listRuns()).toEqual([]);
});

it("queues a deploy as before when its readiness cannot be read: the run checks again before building", async () => {
	const source = await environmentSource("shop", {
		kind: "environment",
		name: "dev",
	});
	if (!source) throw new Error("source missing");
	await seedInspection(host, source, catalogOf());
	// The connection its provider names cannot be read, so neither can its readiness.
	await host.records.putConfig("shop", {
		version: 5,
		environments: {
			dev: {
				branch: "main",
				provider: { aws: { region: "us-east-2", connection: "main" } },
			},
		},
	});
	const get = connections.get.bind(connections);
	const unreadable = vi
		.spyOn(connections, "get")
		.mockImplementation(async (id) => {
			if (id.startsWith("aws")) throw new Error("connections unreadable");
			return get(id);
		});
	const queued = await call(
		app,
		"POST",
		"/projects/shop/environments/dev/deploy",
		{},
	);
	expect(unreadable).toHaveBeenCalledWith("aws:main");
	unreadable.mockRestore();
	expect(queued.status).toBe(200);
	expect(await listRuns()).toHaveLength(1);
});
