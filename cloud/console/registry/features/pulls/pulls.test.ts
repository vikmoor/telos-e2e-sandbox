import { type ConfigDocument, filedAt, type Target } from "telos/platform";
import { putStoredReceipt } from "telos/platform/fixtures";
import { useTestApp } from "telos/testing";
import { beforeEach, expect, it } from "vitest";
import { DEFAULT_WORKSPACE_ID } from "~registry/access/workspace-context.ts";
import { controlStore } from "~registry/ports/control/control.port.ts";
import { FakeExecutor } from "~registry/ports/executor/executor.fake.ts";
import { FakeGitHub } from "~registry/ports/github/github.fake.ts";
import type { PullRequest } from "~registry/ports/github/github.port.ts";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import {
	buildOf,
	call,
	catalogOf,
	previewOf,
	readyDatabase,
	receiptOf,
	SESSION_KEY,
	savedConfig,
	seedInspection,
} from "~registry/testing/support.ts";
import {
	deploymentSettingsRevision,
	documentRevision,
} from "../config/settings.ts";
import { connections, githubStore } from "../connections/store.ts";
import { archiveHistory } from "../deploys/history.ts";
import {
	type Deploy,
	expiredRun,
	listRuns,
	presentRun,
	previewRemoval,
	type Run,
	submit,
} from "../deploys/runs.ts";
import { saveProject } from "../projects/projects.ts";
import { approvalHolds, readApproval } from "./reviews.ts";

/** Where the hosted worker records a preview of this project was made from. */
const madeFrom = { repository: "acme/shop", directory: "examples/shop" };

function required<T>(value: T | undefined): T {
	if (value === undefined) throw new Error("Missing test fixture");
	return value;
}

const host = memoryHost();
const gh = new FakeGitHub();
const runner = new FakeExecutor();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { Host: host, GitHub: gh, Executor: runner },
});
const config: ConfigDocument = {
	version: 5,
	environments: {
		production: {
			branch: "main",
			deploy: "manual",
			provider: { aws: { region: "us-east-1" } },
			previews: { ttl: "7d", max: 2 },
		},
	},
};
const pull: PullRequest = {
	number: 5,
	title: "Change shop",
	url: "https://github.com/acme/shop/pull/5",
	state: "open",
	draft: false,
	sha: "commit-one",
	branch: "feature/shop",
	base: "main",
	fork: false,
};
const path = "/projects/shop/pulls/5";
const sync = async () => {
	for (const sha of new Set([
		"head-of-main",
		...Object.values(gh.heads),
		...(gh.pulls["acme/shop"] ?? []).map((p) => p.sha),
	]))
		await seedInspection(host, {
			project: "shop",
			repository: "acme/shop",
			directory: "examples/shop",
			sha,
		});
	return call(app, "POST", "/workspace/sync", {});
};
const review = () =>
	call<{ ready: boolean; approval: unknown; changes: unknown[] }>(
		app,
		"GET",
		path,
	);
/**
 * The receipt entry of `Shop` as a deploy of `target` records it: a
 * preview shares its base's instance, an environment uses its own. The
 * instance is filed ready unless it is on file already: a receipt names
 * only instances a deploy found on record.
 */
async function receiptDatabase(target: Target) {
	const owner = {
		kind: "environment",
		name: target.kind === "preview" ? target.environment : target.name,
	} as const;
	const instance = { kind: "database", name: "Shop", owner } as const;
	const filed = (await host.records.listResources("shop")).find((record) =>
		filedAt(record, instance),
	);
	const record =
		filed ?? (await readyDatabase(host, "shop", owner.name, "Shop"));
	return {
		name: "Shop",
		applied: ["0000_initial.sql"],
		provider: "neon",
		resource: "Shop",
		instance,
		generation: record.status === "ready" ? record.generation : "g1",
	};
}
async function complete(run: Run) {
	await host.records.putCatalog("shop", "fp-1", catalogOf());
	await putStoredReceipt(
		host.records,
		"shop",
		receiptOf({
			stage: run.request.target.name,
			target: run.request.target,
			databases: [await receiptDatabase(run.request.target)],
			runId: run.id,
			commit: run.request.source.sha,
			documentRevision: documentRevision(run.request.config),
		}),
	);
	await host.records.putPreview(
		"shop",
		previewOf({ environment: "production", source: madeFrom }),
	);
	runner.finish(buildOf(run), { status: "succeeded" });
	await sync();
}
const approvalInput = (run: Run) => ({
	runId: run.id,
	sha: run.request.source.sha,
	settingsRevision: run.request.settingsRevision,
});
beforeEach(async () => {
	Object.assign(host, memoryHost());
	Object.assign(gh, new FakeGitHub());
	Object.assign(runner, new FakeExecutor());
	connections.reset();
	await call(app, "POST", "/github/complete", { code: "good-code" });
	await githubStore.saveInstallation({
		id: 77,
		account: "acme",
		at: "2026-01-01T00:00:00.000Z",
	});
	await saveProject({
		name: "shop",
		repository: "acme/shop",
		directory: "examples/shop",
	});
	await host.records.putConfig("shop", structuredClone(config));
	// The catalog declares the Shop database; previews fork the base environment's ready resource.
	await readyDatabase(host, "shop", "production", "Shop");
	gh.pulls["acme/shop"] = [{ ...pull }];
});

it("reconciles without a browser, pins inputs, waits for review, and merges the approved SHA", async () => {
	expect((await review()).body.ready).toBe(false);
	expect(
		(await call(app, "POST", `${path}/merge`, { sha: pull.sha })).status,
	).toBe(409);
	expect((await sync()).status).toBe(200);
	const [run] = await listRuns();
	expect(run).toBeDefined();
	expect(run).toMatchObject({
		status: "running",
		request: {
			source: { sha: pull.sha, directory: "examples/shop" },
			settingsRevision: deploymentSettingsRevision(config, {
				kind: "preview",
				name: "pr-5",
				environment: "production",
			}),
			target: { kind: "preview", name: "pr-5", environment: "production" },
		},
	});
	// The target travels in the snapshot, as resolved here, never as a flag the worker classifies again.
	expect(runner.starts[0]?.command).toContain(
		"deploy --stage pr-5 --origin pr",
	);
	expect(runner.starts[0]?.command).not.toContain("--from");
	expect(runner.starts[0]?.snapshot).toEqual({
		project: "shop",
		runId: run?.id,
		sha: pull.sha,
		configRevision: documentRevision(config),
		settingsRevision: run?.request.settingsRevision,
		config,
		action: "deploy",
		target: { kind: "preview", name: "pr-5", environment: "production" },
		source: { repository: "acme/shop", directory: "examples/shop" },
	});
	await sync();
	expect(runner.starts).toHaveLength(1);
	expect(
		(await call(app, "POST", `${path}/approve`, approvalInput(required(run))))
			.status,
	).toBe(409);
	await complete(required(run));
	expect((await review()).body).toMatchObject({ ready: true, approval: null });
	expect(gh.checks.at(-1)?.check.conclusion).not.toBe("success");
	expect(
		(await call(app, "POST", `${path}/approve`, approvalInput(required(run))))
			.status,
	).toBe(200);
	expect(gh.checks.at(-1)?.check.conclusion).toBe("success");
	expect(
		(await call(app, "POST", `${path}/merge`, { sha: "stale" })).status,
	).toBe(409);
	expect(
		(await call(app, "POST", `${path}/merge`, { sha: pull.sha })).status,
	).toBe(200);
	expect(gh.merges).toEqual([
		{ repository: "acme/shop", number: 5, sha: pull.sha },
	]);
});

it("is not ready to approve while a deploy of the preview that did not complete leaves what runs there uncertain", async () => {
	await sync();
	const [run] = await listRuns();
	await complete(required(run));
	expect((await review()).body.ready).toBe(true);
	// A later deploy of the preview handed its application something, then never completed.
	const target = {
		kind: "preview",
		name: "pr-5",
		environment: "production",
	} as const;
	await host.records.putFootprint("shop", {
		target,
		attempt: "cut-short",
		instances: [],
		at: "2026-09-02T10:00:00.000Z",
	});
	expect((await review()).body.ready).toBe(false);
	expect(
		(await call(app, "POST", `${path}/approve`, approvalInput(required(run))))
			.status,
	).toBe(409);
	const preview = await call<{ preview: { problems: string[] } }>(
		app,
		"GET",
		"/projects/shop/previews/pr-5",
	);
	expect(preview.body.preview.problems).toEqual([
		expect.stringMatching(
			/A deploy of pr-5 \(cut-short, started .+\) did not complete: what is running there now is uncertain/u,
		),
	]);
	// A deploy that completes resolves it, and removes what it resolved.
	await host.records.deleteFootprint("shop", "pr-5", "cut-short");
	expect((await review()).body.ready).toBe(true);
});

it("is not ready to approve while the preview reaches a shared database through an access replaced since it was deployed", async () => {
	await sync();
	const run = required((await listRuns())[0]);
	await complete(run);
	const shared = {
		kind: "database",
		name: "Shop",
		owner: { kind: "environment", name: "production" },
	} as const;
	// The preview shares production's Shop, and was given the access its record named then.
	const deployedWith = (generation: string) =>
		putStoredReceipt(
			host.records,
			"shop",
			receiptOf({
				stage: "pr-5",
				target: { kind: "preview", name: "pr-5", environment: "production" },
				runId: run.id,
				commit: run.request.source.sha,
				documentRevision: documentRevision(run.request.config),
				databases: [
					{ name: "Shop", resource: "Shop", instance: shared, generation },
				],
			}),
		);
	await readyDatabase(host, "shop", "production", "Shop", { generation: "g1" });
	await deployedWith("g1");
	expect((await review()).body.ready).toBe(true);
	expect(
		(await call(app, "POST", `${path}/approve`, approvalInput(run))).status,
	).toBe(200);
	// Its URL is replaced: the base's record names a new generation the preview's application was not given.
	await readyDatabase(host, "shop", "production", "Shop", { generation: "g2" });
	const now = await call<{ ready: boolean; problems: string[] }>(
		app,
		"GET",
		path,
	);
	expect(now.body.ready).toBe(false);
	const earlier =
		/^The deployed application of pr-5 still uses the earlier access of database Shop in production: .*Deploy pr-5 again to apply it/u;
	expect(now.body.problems).toEqual([expect.stringMatching(earlier)]);
	const preview = await call<{ preview: { problems: string[] } }>(
		app,
		"GET",
		"/projects/shop/previews/pr-5",
	);
	expect(preview.body.preview.problems).toEqual([
		expect.stringMatching(earlier),
	]);
	// The worker revokes the approval it no longer matches.
	await sync();
	expect(await readApproval("shop", 5)).toBeUndefined();
	expect(
		(await call(app, "POST", `${path}/approve`, approvalInput(run))).status,
	).toBe(409);
	// Deployed again with the new access, it is ready again.
	await deployedWith("g2");
	expect((await review()).body.ready).toBe(true);
	// Provisioned again, and that failed: what it reaches cannot be confirmed.
	await readyDatabase(host, "shop", "production", "Shop", {
		generation: "g2",
		status: "failed",
		during: "provision",
		error: "Neon refused",
	});
	const provisioning = await call<{ ready: boolean; problems: string[] }>(
		app,
		"GET",
		path,
	);
	expect(provisioning.body).toMatchObject({
		ready: false,
		problems: [
			expect.stringMatching(
				/^What the deployed application of pr-5 reaches through database Shop in production cannot be confirmed: /u,
			),
		],
	});
	// The database the deploy used is no longer on record.
	await host.records.deleteResourceIfUnchanged(
		"shop",
		required(
			await host.records.getResource("shop", "production", "database", "Shop"),
		),
	);
	const gone = await call<{ ready: boolean; problems: string[] }>(
		app,
		"GET",
		path,
	);
	expect(gone.body).toMatchObject({
		ready: false,
		problems: [
			expect.stringMatching(
				/^The database this deploy of pr-5 used, database Shop in production, is no longer on record\./u,
			),
		],
	});
});

it("stores an approval before its check: a failed store leaves no check saying approved", async () => {
	await sync();
	const [run] = await listRuns();
	await complete(required(run));
	const set = host.secrets.set;
	host.secrets.set = async () => {
		throw new Error("store unavailable");
	};
	const checks = gh.checks.length;
	expect(
		(await call(app, "POST", `${path}/approve`, approvalInput(required(run))))
			.status,
	).not.toBe(200);
	host.secrets.set = set;
	expect(gh.checks.slice(checks)).toEqual([]);
	expect(await readApproval("shop", 5)).toBeUndefined();
});

it("keeps an approval whose check could not be written, and the worker's next pass writes it", async () => {
	await sync();
	const [run] = await listRuns();
	await complete(required(run));
	gh.createCheckRun = async () => {
		throw new Error("GitHub unavailable");
	};
	try {
		expect(
			(await call(app, "POST", `${path}/approve`, approvalInput(required(run))))
				.status,
		).not.toBe(200);
	} finally {
		delete (gh as Partial<FakeGitHub>).createCheckRun;
	}
	expect(await readApproval("shop", 5)).toMatchObject({
		runId: run?.id,
		unchecked: true,
	});
	expect(gh.checks.at(-1)?.check.conclusion).not.toBe("success");
	await sync();
	expect(gh.checks.at(-1)?.check).toMatchObject({
		sha: pull.sha,
		conclusion: "success",
	});
	const approval = await readApproval("shop", 5);
	expect(approval).toMatchObject({ runId: run?.id });
	expect(approval?.unchecked).toBeUndefined();
	// Written once: a later pass leaves the check as it is.
	const checks = gh.checks.length;
	await sync();
	expect(gh.checks).toHaveLength(checks);
});

it("holds an approval only for the ready preview's run, head commit, and settings", async () => {
	const approval = { runId: "r1", sha: "s1", settingsRevision: "v1" };
	const context = {
		ready: true,
		run: { id: "r1" },
		pull: { sha: "s1" },
		revision: "v1",
	};
	expect(approvalHolds(approval, context)).toBe(true);
	expect(approvalHolds(undefined, context)).toBe(false);
	expect(approvalHolds(approval, { ...context, ready: false })).toBe(false);
	expect(approvalHolds(approval, { ...context, run: { id: "r2" } })).toBe(
		false,
	);
	expect(approvalHolds(approval, { ...context, pull: { sha: "s2" } })).toBe(
		false,
	);
	expect(approvalHolds(approval, { ...context, revision: "v2" })).toBe(false);
	// The worker's pass revokes one that stopped holding, and the new head's check says review is required.
	await sync();
	const [run] = await listRuns();
	await complete(required(run));
	await call(app, "POST", `${path}/approve`, approvalInput(required(run)));
	expect(gh.checks.at(-1)?.check.conclusion).toBe("success");
	gh.pulls["acme/shop"] = [{ ...pull, sha: "new-head" }];
	await sync();
	expect(await readApproval("shop", 5)).toBeUndefined();
	expect(
		gh.checks.find(
			(c) => c.check.sha === "new-head" && c.check.title === "Review required",
		),
	).toBeDefined();
});

it("revokes approval on config edits and retries the frozen inputs, not newer settings", async () => {
	await sync();
	const [run] = await listRuns();
	await complete(required(run));
	await call(app, "POST", `${path}/approve`, approvalInput(required(run)));
	const saved = await call(app, "PUT", "/projects/shop/config", {
		revision: documentRevision(config),
		config: {
			...config,
			environments: {
				production: {
					...config.environments.production,
					provider: { aws: { region: "us-west-2" } },
				},
			},
		},
	});
	expect(saved.status).toBe(200);
	expect(await readApproval("shop", 5)).toBeUndefined();
	expect(
		(await call(app, "POST", `${path}/approve`, approvalInput(required(run))))
			.status,
	).toBe(409);
	expect(
		(await call(app, "POST", `/projects/shop/deploys/${run?.id}/retry`, {}))
			.status,
	).toBe(200);
	const [retry] = await listRuns();
	expect(retry?.id).not.toBe(run?.id);
	expect(retry?.request).toEqual(run?.request);
	await sync();
	expect(runner.starts[1]?.snapshot?.config).toEqual(config);
	expect(
		(await call(app, "POST", `${path}/merge`, { sha: pull.sha })).status,
	).toBe(409);
});

it("serializes infrastructure changes and cleans up a closed PR from its original snapshot", async () => {
	await sync();
	const [first] = await listRuns();
	gh.pulls["acme/shop"] = [{ ...pull, sha: "commit-two" }];
	await sync();
	expect(runner.starts).toHaveLength(1);
	expect((await listRuns()).filter((r) => r.status === "queued")).toHaveLength(
		1,
	);
	await complete(required(first));
	const [second] = await listRuns();
	expect(second?.status).toBe("running");
	await complete(required(second));
	gh.pulls["acme/shop"] = [{ ...pull, sha: "commit-two", state: "closed" }];
	await sync();
	const [cleanup] = await listRuns();
	expect(cleanup?.request).toMatchObject({
		action: "destroy",
		source: { sha: "commit-two" },
		settingsRevision: second?.request.settingsRevision,
	});
	expect(runner.starts.at(-1)?.command).toBe("destroy --stage pr-5 --yes");
	expect(runner.starts.at(-1)?.snapshot).toMatchObject({
		action: "destroy",
		target: { kind: "preview", name: "pr-5", environment: "production" },
	});
	await sync();
	expect(
		(await listRuns()).filter((r) => r.request.action === "destroy"),
	).toHaveLength(1);
});

it("requires a matching receipt and never approves a previous deployment after a new push", async () => {
	await putStoredReceipt(
		host.records,
		"shop",
		receiptOf({ stage: "pr-5", runId: "old" }),
	);
	await sync();
	const [run] = await listRuns();
	runner.finish(buildOf(run), { status: "succeeded" });
	await sync();
	expect((await listRuns())[0]).toMatchObject({
		status: "failed",
		error: expect.stringContaining("without a receipt"),
	});
	expect((await review()).body.ready).toBe(false);
	await call(app, "POST", `/projects/shop/deploys/${run?.id}/retry`, {});
	await sync();
	const [retry] = await listRuns();
	await complete(required(retry));
	await call(app, "POST", `${path}/approve`, approvalInput(required(retry)));
	gh.pulls["acme/shop"] = [{ ...pull, sha: "new-head" }];
	expect(
		(await call(app, "POST", `${path}/merge`, { sha: pull.sha })).status,
	).toBe(409);
	await sync();
	expect(await readApproval("shop", 5)).toBeUndefined();
});

it("skips forks, drafts, and unmatched target branches; caps previews and reaps expired ones", async () => {
	gh.pulls["acme/shop"] = [
		{ ...pull, fork: true },
		{ ...pull, number: 6, draft: true },
		{ ...pull, number: 7, base: "unknown" },
	];
	await sync();
	expect(await listRuns()).toEqual([]);
	gh.pulls["acme/shop"] = [
		{ ...pull },
		{ ...pull, number: 6 },
		{ ...pull, number: 7 },
	];
	await sync();
	expect(await listRuns()).toHaveLength(2);
	expect(runner.starts).toHaveLength(1);
	const first = required(
		(await listRuns()).find((r) => r.status === "running"),
	);
	await complete(first);
	await host.records.putPreview(
		"shop",
		previewOf({
			environment: "production",
			source: madeFrom,
			expiresAt: "2025-01-01T00:00:00Z",
		}),
	);
	await sync();
	expect(
		(await listRuns()).some(
			(r) => r.request.action === "destroy" && r.trigger.kind === "expired",
		),
	).toBe(true);
});

it("removes an expired preview whose first deploy failed, with no receipt, from its own inputs", async () => {
	await sync();
	const first = required(
		(await listRuns()).find((r) => r.status === "running"),
	);
	// The deploy wrote the preview's record before creating its database, then failed.
	await host.records.putPreview(
		"shop",
		(({ deployedAt: _deployedAt, ...rest }) => rest)(
			previewOf({
				source: madeFrom,
				environment: "production",
				expiresAt: "2025-01-01T00:00:00Z",
			}),
		),
	);
	await host.records.putResource("shop", {
		...(await readyDatabase(host, "shop", "production", "Shop")),
		owner: { kind: "preview", name: "pr-5", environment: "production" },
		forkOf: {
			kind: "database",
			name: "Shop",
			owner: { kind: "environment", name: "production" },
		},
	});
	runner.finish(required(first.buildId), {
		status: "failed",
		error: "database Reports: no such resource",
	});
	await sync();
	expect(await host.records.getReceipt("shop", "pr-5")).toBeUndefined();
	const listed = await call<{ previews: { name: string }[] }>(
		app,
		"GET",
		"/projects/shop/environments/production/previews",
	);
	expect(listed.body.previews.map((preview) => preview.name)).toEqual(["pr-5"]);
	const removal = (await listRuns()).find(
		(r) => r.request.action === "destroy" && r.trigger.kind === "expired",
	);
	expect(removal?.request).toMatchObject({
		action: "destroy",
		target: { kind: "preview", name: "pr-5", environment: "production" },
	});
});

it("deduplicates concurrent submissions atomically and leaves queries read-only", async () => {
	await sync();
	const [first] = await listRuns();
	const results = await Promise.all(
		Array.from({ length: 5 }, () =>
			submit(
				...expiredRun(
					required(previewRemoval(required(first).request)),
					"same",
				),
			),
		),
	);
	expect(new Set(results.map((r) => r.id)).size).toBe(1);
	expect(await listRuns()).toHaveLength(2);
	await call(app, "GET", "/projects/shop/deploys");
	await review();
	expect(runner.starts).toHaveLength(1);
	await controlStore.acquireWorkspaceLease(
		DEFAULT_WORKSPACE_ID,
		"other-worker",
		Date.UTC(2099, 0, 1),
		0,
	);
	expect((await sync()).body).toMatchObject({ busy: true });
	expect(runner.starts).toHaveLength(1);
});

it("tracks exact branch heads and installs branch rules with every project check", async () => {
	gh.pulls["acme/shop"] = [];
	await host.records.putConfig("shop", {
		...config,
		environments: {
			production: {
				...required(config.environments.production),
				deploy: "on-push",
			},
		},
	});
	await saveProject({
		name: "site",
		repository: "acme/shop",
		directory: "site",
	});
	await host.records.putConfig("site", config);
	expect(
		(
			await call(
				app,
				"POST",
				"/projects/shop/environments/production/protect",
				{},
			)
		).status,
	).toBe(200);
	expect(gh.protections[0]).toMatchObject({
		branch: "main",
		checks: ["Telos / shop", "Telos / site"],
	});
	await sync();
	expect((await listRuns())[0]?.request.source.sha).toBe("head-of-main");
	gh.heads["acme/shop:main"] = "next-main";
	await sync();
	expect((await listRuns())[0]).toMatchObject({
		status: "queued",
		request: { source: { sha: "next-main" } },
	});
});

it("invalidates approval immediately for retry and refuses approval during teardown or after expiry", async () => {
	await sync();
	const run = required((await listRuns())[0]);
	await complete(run);
	await call(app, "POST", `${path}/approve`, approvalInput(run));
	await call(app, "POST", `/projects/shop/deploys/${run.id}/retry`, {});
	expect(await readApproval("shop", 5)).toBeUndefined();
	expect((await review()).body.ready).toBe(false);
	await sync();
	const retry = required((await listRuns())[0]);
	await complete(retry);
	await host.records.putPreview(
		"shop",
		previewOf({
			environment: "production",
			source: madeFrom,
			expiresAt: "2025-01-01T00:00:00Z",
		}),
	);
	expect(
		(await call(app, "POST", `${path}/approve`, approvalInput(retry))).status,
	).toBe(409);
	await sync();
	expect((await review()).body.ready).toBe(false);
});

it("keeps a running project locked while recovering an uncertain build start", async () => {
	runner.failNext = "connection reset before response";
	await sync();
	// The second worker pass recovers the same durable request instead of creating a retry.
	await sync();
	expect(await listRuns()).toHaveLength(1);
	expect(runner.starts).toHaveLength(1);
	expect((await listRuns())[0]?.status).toBe("running");
});

it("recreates a reopened PR at the same commit without continually recreating expired previews", async () => {
	await sync();
	const initial = required((await listRuns())[0]);
	await complete(initial);
	gh.pulls["acme/shop"] = [{ ...pull, state: "closed" }];
	await sync();
	const cleanup = required((await listRuns())[0]);
	await host.records.deleteReceipt("shop", "pr-5");
	await host.records.deletePreview("shop", "pr-5");
	runner.finish(buildOf(cleanup), { status: "succeeded" });
	await sync();
	gh.pulls["acme/shop"] = [{ ...pull }];
	await sync();
	const reopened = required((await listRuns())[0]);
	expect(reopened.request.action).toBe("deploy");
	expect(reopened.id).not.toBe(initial.id);
	await complete(reopened);
	await host.records.putPreview(
		"shop",
		previewOf({
			environment: "production",
			source: madeFrom,
			expiresAt: "2025-01-01T00:00:00Z",
		}),
	);
	await sync();
	const expiry = required((await listRuns())[0]);
	expect(expiry.request.action).toBe("destroy");
	await host.records.deleteReceipt("shop", "pr-5");
	await host.records.deletePreview("shop", "pr-5");
	runner.finish(buildOf(expiry), { status: "succeeded" });
	await sync();
	expect(
		(await listRuns()).filter((r) => r.request.action === "deploy"),
	).toHaveLength(2);
});

it("shows why a building deploy's status cannot be read, and since when, until it can", async () => {
	await sync();
	const started = required((await listRuns())[0]);
	expect(started).toMatchObject({ status: "running" });
	runner.statusFailure = new Error("AccessDenied: the build role was revoked");
	await sync();
	const first = required((await listRuns())[0]);
	if (first.status !== "running") throw new Error("not running");
	const since = required(first.unreadable).since;
	await sync();
	const again = required((await listRuns())[0]);
	// Still building: it ends only with its build, and keeps when it was first unreadable.
	expect(again).toMatchObject({
		status: "running",
		unreadable: { since, reason: "AccessDenied: the build role was revoked" },
	});
	const listed = await call<{ deploys: Deploy[] }>(
		app,
		"GET",
		"/projects/shop/deploys",
	);
	expect(
		listed.body.deploys.find((deploy) => deploy.id === started.id)?.error,
	).toMatch(/status cannot be read \(since .+\): AccessDenied/u);
	runner.statusFailure = undefined;
	await sync();
	expect(required((await listRuns())[0])).not.toHaveProperty("unreadable");
});

it("deploys a reopened PR again once its closing has been compacted out of the run store into history", async () => {
	await sync();
	const initial = required((await listRuns())[0]);
	await complete(initial);
	gh.pulls["acme/shop"] = [{ ...pull, state: "closed" }];
	await sync();
	const cleanup = required((await listRuns())[0]);
	expect(cleanup.trigger.kind).toBe("closed");
	await host.records.deleteReceipt("shop", "pr-5");
	await host.records.deletePreview("shop", "pr-5");
	runner.finish(buildOf(cleanup), { status: "succeeded" });
	await sync();
	// Both compacted out of the run store: only archived history knows them now, with their triggers.
	const finished = (await listRuns()).filter((run) =>
		[initial.id, cleanup.id].includes(run.id),
	);
	await archiveHistory(finished.map(presentRun));
	const kept = JSON.parse(
		(await host.secrets.get("telos-console", "deploys", "RunsV3")) ?? "[]",
	) as { id: string }[];
	await host.secrets.set(
		"telos-console",
		"deploys",
		"RunsV3",
		JSON.stringify(
			kept.filter((run) => ![initial.id, cleanup.id].includes(run.id)),
		),
	);
	expect(await listRuns()).toEqual([]);
	gh.pulls["acme/shop"] = [{ ...pull }];
	await sync();
	const reopened = required((await listRuns())[0]);
	expect(reopened).toMatchObject({
		request: { action: "deploy", source: { sha: pull.sha, number: 5 } },
		trigger: { kind: "pull", reopened: cleanup.id },
	});
	// Keyed by the archived closing: the next pass sees it requested, and queues nothing more.
	await complete(reopened);
	await sync();
	expect(
		(await listRuns()).filter((run) => run.request.action === "deploy"),
	).toHaveLength(1);
});

it("removes an environment with frozen deployment inputs before allowing configuration deletion", async () => {
	gh.pulls["acme/shop"] = [];
	const target = "/projects/shop/environments/production";
	expect((await call(app, "POST", `${target}/deploy`, {})).status).toBe(200);
	await sync();
	const run = required((await listRuns())[0]);
	await putStoredReceipt(
		host.records,
		"shop",
		receiptOf({ stage: "production", runId: run.id }),
	);
	runner.finish(buildOf(run), { status: "succeeded" });
	await sync();
	expect(
		(
			await call(app, "DELETE", `${target}/config`, {
				revision: documentRevision(config),
			})
		).status,
	).toBe(422);
	expect((await call(app, "POST", `${target}/destroy`, {})).status).toBe(200);
	const queued = required((await listRuns())[0]);
	expect(queued.request).toEqual({ ...run.request, action: "destroy" });
	await sync();
	const cleanup = required((await listRuns())[0]);
	await host.records.deleteReceipt("shop", "production");
	runner.finish(buildOf(cleanup), { status: "succeeded" });
	await sync();
	// Tearing down the application keeps the environment's resources, and they keep its configuration.
	const held = await call<{ error: { details: string[] } }>(
		app,
		"DELETE",
		`${target}/config`,
		{ revision: documentRevision(config) },
	);
	expect(held.status).toBe(422);
	expect(held.body.error.details).toEqual(["production holds database Shop."]);
	await host.records.deleteResource("shop", "production", "database", "Shop");
	expect(
		(
			await call(app, "DELETE", `${target}/config`, {
				revision: documentRevision(config),
			})
		).status,
	).toBe(200);
	expect((await savedConfig(host, "shop"))?.environments).toEqual({});
});

it("does not queue expiry cleanup behind a redeploy that will renew the preview", async () => {
	await sync();
	const first = required((await listRuns())[0]);
	await complete(first);
	await host.records.putPreview(
		"shop",
		previewOf({
			environment: "production",
			source: madeFrom,
			expiresAt: "2025-01-01T00:00:00Z",
		}),
	);
	gh.pulls["acme/shop"] = [{ ...pull, sha: "renewed-code" }];
	await sync();
	expect(
		(await listRuns()).filter((r) => r.request.action === "destroy"),
	).toEqual([]);
	await complete(required((await listRuns())[0]));
	expect(
		(await listRuns()).filter((r) => r.request.action === "destroy"),
	).toEqual([]);
});

it("uses the same individual cleanup for manual expiry and worker reconciliation", async () => {
	await sync();
	const deployed = required((await listRuns())[0]);
	await complete(deployed);
	await host.records.putPreview(
		"shop",
		previewOf({
			environment: "production",
			source: madeFrom,
			expiresAt: "2025-01-01T00:00:00Z",
		}),
	);
	expect(
		(await call(app, "POST", "/projects/shop/previews/reap", {})).status,
	).toBe(200);
	await sync();
	const cleanups = (await listRuns()).filter(
		(r) => r.request.action === "destroy",
	);
	expect(cleanups).toHaveLength(1);
	expect(cleanups[0]?.request).toEqual({
		...deployed.request,
		action: "destroy",
	});
	expect(runner.starts.at(-1)?.command).toBe("destroy --stage pr-5 --yes");
});

it("retries failed cleanup but refuses to replay it after a newer deployment", async () => {
	await sync();
	await complete(required((await listRuns())[0]));
	gh.pulls["acme/shop"] = [{ ...pull, state: "closed" }];
	await sync();
	const cleanup = required((await listRuns())[0]);
	runner.finish(buildOf(cleanup), {
		status: "failed",
		error: "temporary failure",
	});
	await sync();
	expect(
		(await call(app, "POST", `/projects/shop/deploys/${cleanup.id}/retry`, {}))
			.status,
	).toBe(200);
	await sync();
	const retry = required((await listRuns())[0]);
	runner.finish(buildOf(retry), {
		status: "failed",
		error: "temporary failure",
	});
	await sync();
	gh.pulls["acme/shop"] = [{ ...pull, sha: "new-commit" }];
	await sync();
	expect(
		(await call(app, "POST", `/projects/shop/deploys/${retry.id}/retry`, {}))
			.status,
	).toBe(409);
});

it("scopes inline logs to a recorded project run and shows executor progress without advancing work", async () => {
	await sync();
	const run = required((await listRuns())[0]);
	const activity = `/projects/shop/deploys/${run.id}/activity`;
	expect((await call(app, "GET", activity, undefined, null)).status).toBe(401);
	expect(
		(await call(app, "GET", `/projects/other/deploys/${run.id}/activity`))
			.status,
	).toBe(404);
	runner.states.set(buildOf(run), {
		status: "running",
		phase: "PRE_BUILD",
	});
	expect((await call(app, "GET", activity)).body).toMatchObject({
		phase: "Running tests",
		lines: `log of ${buildOf(run)}`,
		canRetry: false,
	});
	runner.states.set(buildOf(run), {
		status: "running",
		phase: "BUILD",
	});
	expect((await call(app, "GET", activity)).body).toMatchObject({
		phase: "Deploying resources",
	});
	const starts = runner.starts.length;
	runner.finish(buildOf(run), {
		status: "failed",
		error: "\u001b[31mtest failure\u001b[0m",
	});
	expect((await call(app, "GET", activity)).body).toMatchObject({
		phase: "Recording failure",
		status: "running",
	});
	expect(runner.starts.length).toBe(starts);
	await sync();
	expect((await call(app, "GET", activity)).body).toMatchObject({
		phase: "Failed",
		error: "test failure",
		canRetry: true,
	});
});

it("fails a preview deployment before it starts when the base environment has no ready database resource", async () => {
	await host.records.putResource("shop", {
		...(await readyDatabase(host, "shop", "production", "Shop")),
		status: "failed",
		during: "provision",
		error: "quota",
	});
	await sync();
	expect(runner.starts.filter((s) => s.command.startsWith("deploy"))).toEqual(
		[],
	);
	expect((await listRuns())[0]).toMatchObject({
		status: "failed",
		phase: "configuration",
		error:
			"Database resource Shop could not be created. Retry it, or bind the name to another database.",
		request: { target: { kind: "preview", name: "pr-5" } },
	});
});

it("retries a preview deploy cut short while it made its database, and only when a deploy left that work", async () => {
	await sync();
	const run = required((await listRuns())[0]);
	const pr5 = {
		kind: "preview",
		name: "pr-5",
		environment: "production",
	} as const;
	/** What a deploy stopped mid-provision leaves: the preview's own instance in flight under a claim. */
	const leftBy = async (by: "deploy" | "job" | "cli") =>
		host.records.putResource("shop", {
			...(await readyDatabase(host, "shop", "production", "Shop")),
			owner: pr5,
			status: "provisioning",
			claim: { id: `${by}-claim`, at: "2026-11-17T00:00:00.000Z", by },
			forkOf: {
				kind: "database",
				name: "Shop",
				owner: { kind: "environment", name: "production" },
			},
		});
	await leftBy("deploy");
	runner.finish(buildOf(run), { status: "failed", error: "terminated" });
	await sync();
	const deploys = () =>
		runner.starts.filter((start) => start.command.startsWith("deploy")).length;
	const before = deploys();
	expect(
		(await call(app, "POST", `/projects/shop/deploys/${run.id}/retry`, {}))
			.status,
	).toBe(200);
	await sync();
	// The pre-deploy check lets it through: its deploy takes the earlier deploy's claim over.
	const retry = required((await listRuns())[0]);
	expect(retry.id).not.toBe(run.id);
	expect(retry.status).not.toBe("failed");
	expect(deploys()).toBe(before + 1);
	runner.finish(buildOf(retry), { status: "failed", error: "terminated" });
	await sync();
	// Work a resource job or someone by hand holds is theirs: the retry stops before it starts.
	for (const by of ["job", "cli"] as const) {
		await leftBy(by);
		const last = required((await listRuns())[0]);
		await call(app, "POST", `/projects/shop/deploys/${last.id}/retry`, {});
		await sync();
		expect((await listRuns())[0]).toMatchObject({
			status: "failed",
			phase: "configuration",
			error: "Database resource Shop is not ready (provisioning).",
		});
		expect(deploys()).toBe(before + 1);
	}
});

it("reads a preview's bound resource from its base environment's bindings", async () => {
	await host.records.deleteResource("shop", "production", "database", "Shop");
	const bound: ConfigDocument = {
		...config,
		environments: {
			production: {
				...required(config.environments.production),
				bindings: { databases: { Shop: "Orders" } },
			},
		},
	};
	await host.records.putConfig("shop", structuredClone(bound));
	await sync();
	expect((await listRuns())[0]).toMatchObject({
		status: "failed",
		error: "Create database resource Orders (bound to Shop) before deploying.",
	});
});

it("keeps an approval when another environment's settings are saved, or the same ones again, and not when its base's change", async () => {
	await sync();
	const run = required((await listRuns())[0]);
	await complete(run);
	expect(
		(await call(app, "POST", `${path}/approve`, approvalInput(run))).status,
	).toBe(200);
	const save = async (environments: ConfigDocument["environments"]) => {
		const stored = await host.records.getConfig("shop");
		return call(app, "PUT", "/projects/shop/config", {
			revision: documentRevision(stored),
			config: { version: 5, environments },
		});
	};
	// The same settings again, and another environment added.
	expect((await save(config.environments)).status).toBe(200);
	expect(
		(
			await save({
				...config.environments,
				staging: {
					branch: "develop",
					deploy: "manual",
					provider: { aws: { region: "us-east-2" } },
				},
			})
		).status,
	).toBe(200);
	await sync();
	expect(await readApproval("shop", 5)).toMatchObject({ runId: run.id });
	// Nothing deploys again: the preview's settings are what it was deployed with.
	expect((await listRuns()).map((r) => r.id)).toEqual([run.id]);
	expect(
		(await call(app, "POST", `${path}/merge`, { sha: pull.sha })).status,
	).toBe(200);
	// Its base's settings changing revokes it.
	expect(
		(
			await save({
				...config.environments,
				production: {
					...required(config.environments.production),
					provider: { aws: { region: "us-west-2" } },
				},
			})
		).status,
	).toBe(200);
	expect(await readApproval("shop", 5)).toBeUndefined();
});
