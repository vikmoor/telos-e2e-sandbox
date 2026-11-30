import { type ConfigDocument, REQUIREMENTS_STAGE } from "telos/platform";
import { useTestApp } from "telos/testing";
import { beforeEach, describe, expect, it } from "vitest";
import {
	decodeExecution,
	failedBeforeBuild,
} from "~registry/domain/execution.ts";
import {
	FakeExecutor,
	serviceError,
} from "~registry/ports/executor/executor.fake.ts";
import { FakeGitHub } from "~registry/ports/github/github.fake.ts";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import {
	call,
	readyDatabase,
	SESSION_KEY,
	seedInspection,
} from "~registry/testing/support.ts";
import { connections, githubStore } from "../connections/store.ts";
import { saveProject } from "../projects/projects.ts";
import {
	enqueueExternalJob,
	enqueueResourceJob,
	listResourceJobs,
	type ResourceJob,
} from "../resources/jobs.ts";
import {
	forgetInspections,
	INSPECTION_START_BOUND_MINUTES,
	inspectionCatalog,
	readInspection,
	refreshInspections,
	requestInspection,
	type Source,
} from "../resources/requirements.ts";
import { enqueue, failRunByOperator, listRuns, type Run } from "./runs.ts";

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
		},
	},
};
const production = { kind: "environment", name: "production" } as const;
const pass = () => call(app, "POST", "/workspace/sync", {});
const runOf = async (id: string): Promise<Run> =>
	required((await listRuns()).find((run) => run.id === id));
const jobOf = async (id: string): Promise<ResourceJob> =>
	required((await listResourceJobs()).find((job) => job.id === id));
const productionRuns = async () =>
	(await listRuns()).filter((run) => run.request.target.name === "production");
const sourceOf = (run: Run): Source => ({
	project: run.request.project,
	repository: run.request.source.repository,
	directory: run.request.source.directory,
	sha: run.request.source.sha,
});
/** The source production deploys: its branch's head. */
const headSource: Source = {
	project: "shop",
	repository: "acme/shop",
	directory: "examples/shop",
	sha: "head-of-main",
};
/** Deploy production by hand: the run, queued. */
async function deploy(): Promise<Run> {
	const response = await call<{ deploy: { id: string } }>(
		app,
		"POST",
		"/projects/shop/environments/production/deploy",
		{},
	);
	expect(response.status).toBe(200);
	return runOf(response.body.deploy.id);
}
/** Queue a resource job on the project, and say whether it was claimed: the project is free. */
async function released(): Promise<boolean> {
	const job = required(
		await enqueueResourceJob({
			project: "shop",
			kind: "database",
			name: "Other",
			owner: production,
			action: "destroy",
		}),
	);
	await pass();
	return (await jobOf(job.id)).status !== "queued";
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
});

describe("a deploy waiting on its commit's requirements", () => {
	it("fails, with its inspection, once the commit's archive is refused for the stated bound", async () => {
		gh.archiveFailure = "GitHub answered 404 for the archive";
		const run = await deploy();
		await pass();
		const inspection = required(await readInspection(sourceOf(run)));
		// Nothing was asked: it waits, saying since when its start fails.
		expect(inspection).toMatchObject({
			status: "queued",
			startFailingSince: expect.any(String),
		});
		expect(await runOf(run.id)).toMatchObject({
			status: "running",
			phase: "requirements",
		});
		app.clock.advance(`${INSPECTION_START_BOUND_MINUTES - 1}m`);
		await pass();
		expect(await readInspection(sourceOf(run))).toMatchObject({
			status: "queued",
			startFailingSince: inspection.startFailingSince,
		});
		app.clock.advance("2m");
		await pass();
		await pass();
		const failedInspection = required(await readInspection(sourceOf(run)));
		expect(failedInspection).toMatchObject({
			status: "failed",
			error: expect.stringContaining("GitHub answered 404 for the archive"),
		});
		expect(failedInspection).not.toHaveProperty("startRequestedAt");
		const failed = await runOf(run.id);
		expect(failed).toMatchObject({
			status: "failed",
			phase: "requirements",
			error: expect.stringContaining("Could not read requirements"),
		});
		expect(failedBeforeBuild(failed)).toBe(true);
		expect(runner.starts).toHaveLength(0);
		expect(await released()).toBe(true);
		// The retry reads the commit again.
		gh.archiveFailure = undefined;
		const retried = await call(
			app,
			"POST",
			`/projects/shop/deploys/${run.id}/retry`,
			{},
		);
		expect(retried.status).toBe(200);
		const again = required(await readInspection(sourceOf(run)));
		expect(again.status).toBe("queued");
		expect(again.attempt).not.toBe(failedInspection.attempt);
	});

	it("fails when its commit was read but the record of it is gone, and a retry reads it again", async () => {
		const run = await deploy();
		const source = sourceOf(run);
		await seedInspection(host, source);
		const id = required(await readInspection(source)).id;
		await host.secrets.unset("shop", REQUIREMENTS_STAGE, id);
		await pass();
		const failed = await runOf(run.id);
		expect(failed).toMatchObject({
			status: "failed",
			phase: "requirements",
			error: expect.stringContaining("no longer on record"),
		});
		expect(failedBeforeBuild(failed)).toBe(true);
		// Without retry, a succeeded inspection is kept; with it, an unreadable one is replaced.
		expect(await requestInspection(source)).toMatchObject({
			status: "succeeded",
		});
		expect(
			(await call(app, "POST", `/projects/shop/deploys/${run.id}/retry`, {}))
				.status,
		).toBe(200);
		expect(await readInspection(source)).toMatchObject({ status: "queued" });
	});

	it("does not wait on the requirements of a source the project no longer deploys", async () => {
		const run = await enqueue({
			project: "shop",
			action: "deploy",
			repository: "acme/shop",
			directory: "examples/shop",
			origin: "branch",
			target: production,
			automatic: { revision: "r1" },
		});
		expect(run.trigger.kind).toBe("push");
		await saveProject({
			name: "shop",
			repository: "acme/shop",
			directory: "examples/other",
		});
		// The old source's archive is gone with the repository it moved from.
		gh.archiveFailure = "GitHub answered 404 for the archive";
		await pass();
		expect(await runOf(run.id)).toMatchObject({
			status: "failed",
			phase: "configuration",
			error: expect.stringContaining("does not run"),
		});
		expect(await readInspection(sourceOf(run))).toBeUndefined();
	});
});

describe("forgetting what was read of a project's commits", () => {
	it("removes inspection entries before their records, so a crash leaves no succeeded entry without its record", async () => {
		const source = {
			project: "shop",
			repository: "acme/shop",
			directory: "examples/shop",
			sha: "abc",
		};
		await seedInspection(host, source);
		const unset = host.secrets.unset.bind(host.secrets);
		host.secrets.unset = async (project, stage, name) => {
			if (stage === REQUIREMENTS_STAGE) throw new Error("crashed");
			return unset(project, stage, name);
		};
		await expect(forgetInspections("shop")).rejects.toThrow("crashed");
		host.secrets.unset = unset;
		expect(await readInspection(source)).toBeUndefined();
		expect(await inspectionCatalog(source)).toBeUndefined();
		expect(await requestInspection(source)).toMatchObject({
			status: "queued",
		});
	});
});

describe("ending a deploy in flight by hand", () => {
	it("cancels a queued run, and one still reading requirements: failed before any build, not forced", async () => {
		gh.archiveFailure = "GitHub is down";
		const reading = await deploy();
		await pass();
		expect(await runOf(reading.id)).toMatchObject({
			status: "running",
			phase: "requirements",
		});
		const queued = await deploy();
		expect(await runOf(queued.id)).toMatchObject({ status: "queued" });
		for (const run of [queued, reading]) {
			const ended = await call<{
				act: string;
				deploy: { status: string; forced?: boolean };
			}>(app, "POST", `/projects/shop/deploys/${run.id}/fail`, {});
			expect(ended.status).toBe(200);
			expect(ended.body.act).toBe("cancelled");
			expect(ended.body.deploy).not.toHaveProperty("forced");
			const after = await runOf(run.id);
			expect(after).toMatchObject({
				status: "failed",
				phase: "requirements",
				error: expect.stringContaining("Cancelled"),
			});
			expect(failedBeforeBuild(after)).toBe(true);
			expect(
				(await call(app, "POST", `/projects/shop/deploys/${run.id}/fail`, {}))
					.status,
			).toBe(409);
		}
		expect(await host.records.listFootprints("shop")).toEqual([]);
		expect(await released()).toBe(true);
	});

	it("never asks for a build once an operator cancelled the run, even mid-start", async () => {
		const run = await deploy();
		await seedInspection(host, sourceOf(run));
		const archive = gh.archiveUrl.bind(gh);
		// The operator cancels between the worker's checks and its ask for the build.
		gh.archiveUrl = async (...args) => {
			expect(await failRunByOperator(run.id, "shop")).toMatchObject({
				act: "cancelled",
			});
			return archive(...args);
		};
		await pass();
		gh.archiveUrl = archive;
		expect(runner.starts).toHaveLength(0);
		const after = await runOf(run.id);
		expect(after).toMatchObject({ status: "failed" });
		expect(failedBeforeBuild(after)).toBe(true);
	});
});

describe("ending a resource job in flight by hand", () => {
	it("forces a job whose build cannot be found, and the next job takes over its claim", async () => {
		// The production head's requirements are read: only the job asks for a build.
		await seedInspection(host, headSource);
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
		await pass();
		await pass();
		const listed = await call<{
			resources: { name: string; job: { endable?: string } | null }[];
		}>(app, "GET", "/projects/shop/environments/production/instances");
		expect(listed.status).toBe(200);
		const held = await jobOf(job.id);
		expect(held).toMatchObject({
			status: "running",
			recovering: expect.stringContaining("Mark it as failed"),
		});
		const run = await deploy();
		await pass();
		expect(await runOf(run.id)).toMatchObject({ status: "queued" });
		const ended = await call<{ act: string; job: { forced?: boolean } }>(
			app,
			"POST",
			`/projects/shop/resource-jobs/${job.id}/fail`,
			{},
		);
		expect(ended.status).toBe(200);
		expect(ended.body.act).toBe("forced");
		const after = await jobOf(job.id);
		expect(after).toMatchObject({
			status: "failed",
			forced: true,
			startRequestedAt: expect.any(String),
			error: expect.stringContaining("--take-over"),
		});
		// The project is free: the deploy that waited starts.
		await pass();
		expect((await productionRuns())[0]).toMatchObject({ status: "running" });
		expect(
			(
				await call(
					app,
					"POST",
					`/projects/shop/resource-jobs/${job.id}/fail`,
					{},
				)
			).status,
		).toBe(409);
		expect(
			(await call(app, "POST", "/projects/shop/resource-jobs/nope/fail", {}))
				.status,
		).toBe(404);
	});

	it("cancels a queued job, and leaves alone one whose build is on record", async () => {
		const queued = required(
			await enqueueResourceJob({
				project: "shop",
				kind: "database",
				name: "Other",
				owner: production,
				action: "destroy",
			}),
		);
		const ended = await call<{ act: string }>(
			app,
			"POST",
			`/projects/shop/resource-jobs/${queued.id}/fail`,
			{},
		);
		expect(ended.body.act).toBe("cancelled");
		const cancelled = await jobOf(queued.id);
		expect(cancelled).toMatchObject({ status: "failed" });
		expect(cancelled).not.toHaveProperty("forced");
		expect(cancelled).not.toHaveProperty("startRequestedAt");
		const building = required(
			await enqueueResourceJob({
				project: "shop",
				kind: "database",
				name: "Other",
				owner: production,
				action: "destroy",
			}),
		);
		await pass();
		expect(await jobOf(building.id)).toMatchObject({
			status: "running",
			buildId: expect.any(String),
		});
		expect(
			(
				await call(
					app,
					"POST",
					`/projects/shop/resource-jobs/${building.id}/fail`,
					{},
				)
			).status,
		).toBe(409);
	});

	it("leaves a claimed external job to the worker, which does it itself", async () => {
		const job = required(
			await enqueueExternalJob({
				project: "shop",
				kind: "database",
				name: "Outside",
				owner: production,
				action: "adopt",
				access: { url: "postgres://u:p@db.example.com/x" },
			}),
		);
		// As a pass cut short left it: claimed, being done.
		const raw = required(
			await host.secrets.get("telos-console", "deploys", "ResourceJobs"),
		);
		await host.secrets.set(
			"telos-console",
			"deploys",
			"ResourceJobs",
			raw.replace(
				'"status":"queued"',
				'"status":"running","startedAt":"2026-01-01T00:00:00.000Z"',
			),
		);
		expect(
			(
				await call(
					app,
					"POST",
					`/projects/shop/resource-jobs/${job.id}/fail`,
					{},
				)
			).status,
		).toBe(409);
	});
});

describe("ending a reading of requirements in flight by hand", () => {
	const source = {
		project: "shop",
		repository: "acme/shop",
		directory: "examples/shop",
		sha: "fresh-commit",
	};

	it("cancels a queued one, and forces one whose build cannot be found", async () => {
		const queued = await requestInspection(source);
		const cancelled = await call<{ act: string }>(
			app,
			"POST",
			`/projects/shop/inspections/${queued.id}/fail`,
			{},
		);
		expect(cancelled.status).toBe(200);
		expect(cancelled.body.act).toBe("cancelled");
		expect(await readInspection(source)).toMatchObject({ status: "failed" });
		await requestInspection(source, true);
		runner.loseNext = "connection reset";
		runner.findUnknown = "CodeBuild listing failed";
		await refreshInspections();
		await refreshInspections();
		const forced = await call<{ act: string }>(
			app,
			"POST",
			`/projects/shop/inspections/${queued.id}/fail`,
			{},
		);
		expect(forced.body.act).toBe("forced");
		expect(await readInspection(source)).toMatchObject({
			status: "failed",
			forced: true,
			startRequestedAt: expect.any(String),
		});
		expect(
			(
				await call(
					app,
					"POST",
					`/projects/shop/inspections/${queued.id}/fail`,
					{},
				)
			).status,
		).toBe(409);
	});

	it("keeps one whose build is on record running while its state cannot be read, even on a 4xx", async () => {
		await requestInspection(source);
		await refreshInspections();
		expect(await readInspection(source)).toMatchObject({
			status: "running",
			buildId: "build-1",
		});
		const status = runner.status.bind(runner);
		runner.status = async () => {
			throw serviceError("ThrottlingException", 400);
		};
		app.clock.advance(`${INSPECTION_START_BOUND_MINUTES + 1}m`);
		await refreshInspections();
		runner.status = status;
		expect(await readInspection(source)).toMatchObject({
			status: "running",
			buildId: "build-1",
		});
	});
});

describe("running work, decoded into its position", () => {
	it("refuses a build on record alongside a request for one, and any state in no current shape", () => {
		const at = "2026-01-01T00:00:00.000Z";
		expect(() =>
			decodeExecution(
				{
					status: "running",
					startedAt: at,
					buildId: "b1",
					startRequestedAt: at,
				},
				"here",
			),
		).toThrow(/buildId with startRequestedAt/u);
		expect(() =>
			decodeExecution(
				{ status: "running", startedAt: at, recovering: "why" },
				"here",
			),
		).toThrow(/recovering without startRequestedAt/u);
		expect(() =>
			decodeExecution(
				{
					status: "failed",
					finishedAt: at,
					error: "boom",
					buildId: "b1",
					startRequestedAt: at,
				},
				"here",
			),
		).toThrow(/buildId with startRequestedAt/u);
		expect(() => decodeExecution({ status: "running" }, "here")).toThrow(
			"here is not in the shape this console stores (startedAt).",
		);
		expect(() =>
			decodeExecution({ status: "failed", finishedAt: at }, "here"),
		).toThrow(/\(error\)/u);
	});
});

describe("what a queued deploy says it waits for", () => {
	it("lists a queued deploy with the resource work its project is busy with", async () => {
		const run = await enqueue({
			project: "shop",
			action: "deploy",
			repository: "acme/shop",
			directory: "examples/shop",
			origin: "manual",
			target: production,
		});
		await enqueueResourceJob({
			project: "shop",
			kind: "database",
			name: "Analytics",
			owner: production,
			action: "create",
			provider: { neon: { region: "aws-us-east-1", connection: "neon" } },
		});
		const listed = await call<{
			deploys: { id: string; waitingFor?: unknown }[];
		}>(app, "GET", "/projects/shop/deploys?environment=production");
		expect(
			listed.body.deploys.find((d) => d.id === run.id)?.waitingFor,
		).toEqual({
			kind: "resource",
			name: "Analytics",
			action: "create",
			stage: "production",
		});
	});
});
