import type { ConfigDocument } from "telos/platform";
import { putStoredReceipt } from "telos/platform/fixtures";
import { useTestApp } from "telos/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { RECORD_ATTEMPTS } from "~registry/domain/builds.ts";
import { failedBeforeBuild } from "~registry/domain/execution.ts";
import {
	FakeExecutor,
	serviceError,
} from "~registry/ports/executor/executor.fake.ts";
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
	seedInspection,
} from "~registry/testing/support.ts";
import { documentRevision } from "../config/settings.ts";
import { connections, githubStore } from "../connections/store.ts";
import { saveProject } from "../projects/projects.ts";
import {
	enqueueResourceJob,
	listResourceJobs,
	type ResourceJob,
} from "../resources/jobs.ts";
import {
	readInspection,
	refreshInspections,
	requestInspection,
} from "../resources/requirements.ts";
import { listRuns, type Run } from "./runs.ts";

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
const production = { kind: "environment", name: "production" } as const;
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
const runOf = async (id: string) =>
	required((await listRuns()).find((run) => run.id === id));
const previewRuns = async () =>
	(await listRuns()).filter((run) => run.request.target.kind === "preview");
const productionRuns = async () =>
	(await listRuns()).filter((run) => run.request.target.name === "production");
const jobOf = async (id: string): Promise<ResourceJob> =>
	required((await listResourceJobs()).find((job) => job.id === id));
/** Finish a preview's deploy as its build would: its receipt and record. */
async function complete(run: Run) {
	await host.records.putCatalog("shop", "fp-1", catalogOf());
	await putStoredReceipt(
		host.records,
		"shop",
		receiptOf({
			stage: run.request.target.name,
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

/**
 * The preview's deploy, whose build the executor accepted while the answer
 * was lost, and the executor cannot yet say whether that build exists.
 */
async function uncertain(): Promise<Run> {
	runner.loseNext = "connection reset before response";
	runner.findUnknown = "CodeBuild listing failed";
	// The pass that queues it starts it; the next looks for its build.
	await sync();
	await sync();
	const run = required((await previewRuns())[0]);
	expect(runner.starts.map((start) => start.job)).toEqual([run.id]);
	expect(run).toMatchObject({
		status: "running",
		phase: "preparing",
		recovering: expect.stringContaining("CodeBuild listing failed"),
	});
	expect(run.status === "running" && run.buildId).toBeFalsy();
	expect(run.status === "running" && run.startRequestedAt).toBeTruthy();
	return run;
}

/** Ask for more work on the project while `run` holds it: a deploy of production, and a resource job. */
async function askForMore(): Promise<string> {
	expect(
		(
			await call(
				app,
				"POST",
				"/projects/shop/environments/production/deploy",
				{},
			)
		).status,
	).toBe(200);
	const job = required(
		await enqueueResourceJob({
			project: "shop",
			kind: "database",
			name: "Other",
			owner: production,
			action: "destroy",
		}),
	);
	return job.id;
}

/** Nothing else of the project starts: its deploy and its resource job wait. */
async function heldBy(run: Run, job: string) {
	expect(await runOf(run.id)).toMatchObject({ status: "running" });
	expect((await productionRuns())[0]).toMatchObject({ status: "queued" });
	expect(await jobOf(job)).toMatchObject({ status: "queued" });
	expect(runner.starts.map((start) => start.job)).toEqual([run.id]);
}

/** The original build is found, and finishes: its own outcome settles the run, and the project is free. */
async function settles(run: Run, job: string) {
	await sync();
	const found = await runOf(run.id);
	expect(found).toMatchObject({ status: "running", buildId: "build-1" });
	expect(found).not.toHaveProperty("recovering");
	expect(found).not.toHaveProperty("startRequestedAt");
	await heldBy(run, job);
	runner.finish("build-1", { status: "failed", error: "pulumi exploded" });
	await sync();
	const settled = await runOf(run.id);
	expect(settled).toMatchObject({
		status: "failed",
		buildId: "build-1",
		error: "pulumi exploded",
	});
	expect(failedBeforeBuild(settled)).toBe(false);
	// Released: the deploy waiting for the project starts (the resource job waits for it in turn).
	await sync();
	expect((await productionRuns())[0]).toMatchObject({ status: "running" });
	expect(runner.starts).toHaveLength(2);
}

/**
 * Once the executor accepts a build, the next `count` writes through
 * `method` fail as S3 answers a conflict (a 4xx) before committing: the
 * build exists, and saving its id does not.
 */
function failWritesAfterAccept(
	count: number,
	method: "compareAndSet" | "set",
): void {
	runner.onAccept = () => {
		runner.onAccept = undefined;
		const original = host.secrets[method] as (
			...args: unknown[]
		) => Promise<unknown>;
		let left = count;
		(host.secrets as Record<string, unknown>)[method] = async (
			...args: unknown[]
		) => {
			if (left > 0) {
				left--;
				throw serviceError("ConditionalRequestConflict", 409);
			}
			return original(...args);
		};
	};
}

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
	await readyDatabase(host, "shop", "production", "Shop");
	// What the resource jobs here delete: one with no record has nothing to delete, and asks for no build.
	await readyDatabase(host, "shop", "production", "Other");
	gh.pulls["acme/shop"] = [{ ...pull }];
});

describe("a deploy whose build was accepted but not recorded", () => {
	it("holds its project through a GitHub token failure, then settles on its build's own outcome", async () => {
		const run = await uncertain();
		const job = await askForMore();
		gh.tokenFailure = "GitHub is unavailable";
		await sync();
		await sync();
		await heldBy(run, job);
		gh.tokenFailure = undefined;
		runner.findUnknown = undefined;
		await settles(run, job);
	});

	it("holds its project through an archive failure, then settles on its build's own outcome", async () => {
		const run = await uncertain();
		const job = await askForMore();
		gh.archiveFailure = "GitHub gave no archive location (502)";
		await sync();
		await sync();
		await heldBy(run, job);
		gh.archiveFailure = undefined;
		runner.findUnknown = undefined;
		await settles(run, job);
	});

	it("holds its project through an executor that refuses starts, which is never asked again while the build may exist", async () => {
		const run = await uncertain();
		const job = await askForMore();
		runner.failNext = serviceError("IdempotentParameterMismatch", 400);
		await sync();
		await sync();
		await heldBy(run, job);
		// The refusal was never asked for: a start while a build may exist is not made.
		expect(runner.failNext).toBeDefined();
		runner.failNext = undefined;
		runner.findUnknown = undefined;
		await settles(run, job);
	});

	it("is found by its id before anything else, even while GitHub fails", async () => {
		const run = await uncertain();
		gh.tokenFailure = "GitHub is unavailable";
		gh.archiveFailure = "GitHub is unavailable";
		runner.findUnknown = undefined;
		await sync();
		expect(await runOf(run.id)).toMatchObject({
			status: "running",
			buildId: "build-1",
		});
		expect(runner.finds).toContain(run.id);
	});

	it("fails a first start the executor refuses, before any build could exist, and frees the project", async () => {
		runner.failNext = serviceError("AccessDeniedException", 403);
		await sync();
		const run = required((await previewRuns())[0]);
		expect(run).toMatchObject({
			status: "failed",
			phase: "preparing",
			error: "AccessDeniedException",
		});
		expect(run).not.toHaveProperty("startRequestedAt");
		expect(failedBeforeBuild(run)).toBe(true);
		const job = await askForMore();
		await sync();
		expect((await productionRuns())[0]).toMatchObject({ status: "running" });
		expect(await jobOf(job)).toMatchObject({ status: "queued" });
	});

	it("does not let a preview requested again start while an uncertain removal of it may run", async () => {
		// The preview exists.
		await sync();
		const deploy = required((await previewRuns())[0]);
		await complete(deploy);
		expect(await runOf(deploy.id)).toMatchObject({ status: "succeeded" });
		// Its pull request closes: removal A is accepted, but the answer is lost.
		gh.pulls["acme/shop"] = [{ ...pull, state: "closed" }];
		runner.loseNext = "socket hang up";
		runner.findUnknown = "CodeBuild listing failed";
		await sync();
		const removal = required((await previewRuns())[0]);
		expect(removal.request.action).toBe("destroy");
		expect(removal).toMatchObject({ status: "running" });
		expect(removal.status === "running" && removal.buildId).toBeFalsy();
		// A transient GitHub failure on the next pass does not fail it.
		gh.tokenFailure = "Bad credentials";
		await sync();
		expect(await runOf(removal.id)).toMatchObject({ status: "running" });
		// The preview is requested again: its deploy waits for the removal.
		gh.tokenFailure = undefined;
		gh.pulls["acme/shop"] = [{ ...pull }];
		expect(
			(await call(app, "POST", "/projects/shop/pulls/5/deploy", {})).status,
		).toBe(200);
		await sync();
		await sync();
		// Requested again (by hand, and by the pull request's reopening): every such deploy waits.
		const waiting = async () =>
			(await previewRuns()).filter(
				(run) =>
					run.request.action === "deploy" &&
					run.id !== deploy.id &&
					run.status === "queued",
			);
		const again = await waiting();
		expect(again.length).toBeGreaterThan(0);
		expect(runner.starts.map((start) => start.job)).toEqual([
			deploy.id,
			removal.id,
		]);
		// The removal's build is found, and runs to the end; only then does a new deploy start.
		runner.findUnknown = undefined;
		await sync();
		expect(await runOf(removal.id)).toMatchObject({
			status: "running",
			buildId: buildOf(await runOf(removal.id)),
		});
		expect(await waiting()).toHaveLength(again.length);
		await host.records.deleteReceipt("shop", "pr-5");
		await host.records.deletePreview("shop", "pr-5");
		runner.finish(buildOf(await runOf(removal.id)), { status: "succeeded" });
		await sync();
		expect(await runOf(removal.id)).toMatchObject({ status: "succeeded" });
		const next = required(
			(await previewRuns()).find(
				(run) => run.request.action === "deploy" && run.status === "running",
			),
		);
		expect(again.map((run) => run.id)).toContain(next.id);
		expect(runner.starts.map((start) => start.job)).toEqual([
			deploy.id,
			removal.id,
			next.id,
		]);
	});
});

describe("a deploy whose build was accepted while saving its id failed", () => {
	it("stays running with its start unrecorded, holds its project, and the next pass records the build", async () => {
		failWritesAfterAccept(RECORD_ATTEMPTS, "compareAndSet");
		await sync();
		const run = required((await previewRuns())[0]);
		expect(run).toMatchObject({
			status: "running",
			phase: "preparing",
			startRequestedAt: expect.any(String),
		});
		expect(run.status === "running" && run.buildId).toBeFalsy();
		expect(failedBeforeBuild(run)).toBe(false);
		const job = await askForMore();
		await heldBy(run, job);
		await settles(run, job);
	});

	it("records the build in the same pass when saving it again succeeds", async () => {
		failWritesAfterAccept(1, "compareAndSet");
		await sync();
		expect(required((await previewRuns())[0])).toMatchObject({
			status: "running",
			buildId: "build-1",
		});
	});
});

describe("marking as failed a deploy whose build cannot be found", () => {
	it("releases the project, and counts the run as one that may have built", async () => {
		const run = await uncertain();
		// Its build wrote the preview's record before anything else, as a deploy's does.
		await host.records.putPreview(
			"shop",
			previewOf({ environment: "production", source: madeFrom }),
		);
		const listed = await call<{
			deploys: { id: string; startRequestedAt?: string; error?: string }[];
		}>(app, "GET", "/projects/shop/deploys");
		expect(listed.body.deploys.find((d) => d.id === run.id)).toMatchObject({
			startRequestedAt: expect.any(String),
			error: expect.stringContaining("Mark it as failed"),
		});
		const forced = await call<{
			deploy: { status: string; forced?: boolean };
		}>(app, "POST", `/projects/shop/deploys/${run.id}/fail`, {});
		expect(forced.status).toBe(200);
		expect(forced.body.deploy).toMatchObject({
			status: "failed",
			forced: true,
		});
		const failed = await runOf(run.id);
		expect(failed).toMatchObject({
			status: "failed",
			forced: true,
			phase: "preparing",
			startRequestedAt: expect.any(String),
		});
		// It may have built: never read as having changed nothing.
		expect(failedBeforeBuild(failed)).toBe(false);
		// The project is free.
		const job = await askForMore();
		await sync();
		expect((await productionRuns())[0]).toMatchObject({ status: "running" });
		expect(await jobOf(job)).toMatchObject({ status: "queued" });
		// Only once: it has finished.
		expect(
			(await call(app, "POST", `/projects/shop/deploys/${run.id}/fail`, {}))
				.status,
		).toBe(409);
	});

	it("refuses a run that is not recovering an unrecorded start", async () => {
		await sync();
		const run = required((await previewRuns())[0]);
		expect(run).toMatchObject({ status: "running", buildId: "build-1" });
		expect(
			(await call(app, "POST", `/projects/shop/deploys/${run.id}/fail`, {}))
				.status,
		).toBe(409);
		expect(
			(await call(app, "POST", "/projects/shop/deploys/nope/fail", {})).status,
		).toBe(404);
		expect(await runOf(run.id)).toMatchObject({ status: "running" });
	});
});

describe("a resource job whose build was accepted but not recorded", () => {
	it("holds its project until its build is found, and settles on its outcome", async () => {
		gh.pulls["acme/shop"] = [];
		const job = required(
			await enqueueResourceJob({
				project: "shop",
				kind: "database",
				name: "Other",
				owner: production,
				action: "destroy",
			}),
		);
		runner.loseNext = "connection reset";
		runner.findUnknown = "CodeBuild listing failed";
		await sync();
		await sync();
		expect(await jobOf(job.id)).toMatchObject({
			status: "running",
			startRequestedAt: expect.any(String),
			recovering: expect.stringContaining("CodeBuild listing failed"),
		});
		// A refusal of another start says nothing of the first, and none is asked for meanwhile.
		runner.failNext = serviceError("IdempotentParameterMismatch", 400);
		expect(
			(
				await call(
					app,
					"POST",
					"/projects/shop/environments/production/deploy",
					{},
				)
			).status,
		).toBe(200);
		await sync();
		await sync();
		expect(await jobOf(job.id)).toMatchObject({ status: "running" });
		expect((await productionRuns())[0]).toMatchObject({ status: "queued" });
		expect(runner.starts.map((start) => start.job)).toEqual([job.id]);
		runner.failNext = undefined;
		runner.findUnknown = undefined;
		await sync();
		expect(await jobOf(job.id)).toMatchObject({
			status: "running",
			buildId: "build-1",
		});
		runner.finish("build-1", { status: "succeeded" });
		await sync();
		expect(await jobOf(job.id)).toMatchObject({ status: "succeeded" });
		await sync();
		expect((await productionRuns())[0]).toMatchObject({ status: "running" });
	});

	it("fails a first start the executor refuses", async () => {
		gh.pulls["acme/shop"] = [];
		const job = required(
			await enqueueResourceJob({
				project: "shop",
				kind: "database",
				name: "Other",
				owner: production,
				action: "destroy",
			}),
		);
		runner.failNext = serviceError("AccessDeniedException", 403);
		await sync();
		const failed = await jobOf(job.id);
		expect(failed).toMatchObject({ status: "failed" });
		expect(failed).not.toHaveProperty("startRequestedAt");
	});

	it("keeps a job whose build was accepted while saving its id failed, and records the build next pass", async () => {
		gh.pulls["acme/shop"] = [];
		const job = required(
			await enqueueResourceJob({
				project: "shop",
				kind: "database",
				name: "Other",
				owner: production,
				action: "destroy",
			}),
		);
		failWritesAfterAccept(RECORD_ATTEMPTS, "compareAndSet");
		await sync();
		const kept = await jobOf(job.id);
		expect(kept).toMatchObject({
			status: "running",
			startRequestedAt: expect.any(String),
		});
		expect(kept.status === "running" && kept.buildId).toBeFalsy();
		// The project stays held: a deploy asked for meanwhile waits.
		expect(
			(
				await call(
					app,
					"POST",
					"/projects/shop/environments/production/deploy",
					{},
				)
			).status,
		).toBe(200);
		await sync();
		expect(await jobOf(job.id)).toMatchObject({
			status: "running",
			buildId: "build-1",
		});
		expect((await productionRuns())[0]).toMatchObject({ status: "queued" });
		expect(runner.starts.map((start) => start.job)).toEqual([job.id]);
	});
});

describe("reading requirements whose build was accepted but not recorded", () => {
	const source = {
		project: "shop",
		repository: "acme/shop",
		directory: "examples/shop",
		sha: "fresh-commit",
	};

	it("stays running until its build is found, whatever a later start would answer", async () => {
		await requestInspection(source);
		runner.loseNext = "connection reset";
		await refreshInspections();
		expect(await readInspection(source)).toMatchObject({
			status: "running",
			startRequestedAt: expect.any(String),
			recovering: "connection reset",
		});
		runner.findUnknown = "CodeBuild listing failed";
		runner.failNext = serviceError("IdempotentParameterMismatch", 400);
		await refreshInspections();
		expect(await readInspection(source)).toMatchObject({ status: "running" });
		runner.failNext = undefined;
		runner.findUnknown = undefined;
		await refreshInspections();
		expect(await readInspection(source)).toMatchObject({
			status: "running",
			buildId: "build-1",
		});
	});

	it("keeps one whose build was accepted while saving its id failed, and records the build next pass", async () => {
		await requestInspection(source);
		failWritesAfterAccept(RECORD_ATTEMPTS, "compareAndSet");
		await refreshInspections();
		const kept = await readInspection(source);
		expect(kept).toMatchObject({
			status: "running",
			startRequestedAt: expect.any(String),
		});
		expect(kept?.status === "running" && kept.buildId).toBeFalsy();
		await refreshInspections();
		expect(await readInspection(source)).toMatchObject({
			status: "running",
			buildId: "build-1",
		});
	});

	it("is not failed when its build's state cannot be read", async () => {
		await requestInspection(source);
		await refreshInspections();
		runner.statusFailure = serviceError("ThrottlingException", 400);
		await refreshInspections();
		expect(await readInspection(source)).toMatchObject({
			status: "running",
			buildId: "build-1",
		});
		runner.statusFailure = undefined;
		runner.finish("build-1", { status: "failed", error: "boom" });
		await refreshInspections();
		expect(await readInspection(source)).toMatchObject({ status: "failed" });
	});

	it("fails a first start the executor refuses", async () => {
		await requestInspection(source);
		runner.failNext = serviceError("AccessDeniedException", 403);
		await refreshInspections();
		const failed = await readInspection(source);
		expect(failed).toMatchObject({ status: "failed" });
		expect(failed).not.toHaveProperty("startRequestedAt");
	});
});
