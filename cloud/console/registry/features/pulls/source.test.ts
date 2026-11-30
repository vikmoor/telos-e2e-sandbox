import type { ConfigDocument } from "telos/platform";
import { putStoredReceipt } from "telos/platform/fixtures";
import { useTestApp } from "telos/testing";
import { beforeEach, describe, expect, it } from "vitest";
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
	seedInspection,
} from "~registry/testing/support.ts";
import { documentRevision } from "../config/settings.ts";
import { connections, githubStore } from "../connections/store.ts";
import {
	deploySnapshot,
	listRuns,
	type PullDeploy,
	type Run,
	submit,
} from "../deploys/runs.ts";
import { previewSource, requestSource } from "../deploys/sources.ts";
import type { Preview } from "../environments/environments.api.ts";
import { saveProject } from "../projects/projects.ts";
import { removalInputs } from "./removal.ts";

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
			deploy: "on-push",
			provider: { aws: { region: "us-east-1" } },
			previews: { ttl: "7d" },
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
const pr5 = {
	kind: "preview",
	name: "pr-5",
	environment: "production",
} as const;
const shop = { repository: "acme/shop", directory: "examples/shop" } as const;

const sync = async () => {
	for (const repository of ["acme/shop", "acme/site"])
		for (const directory of ["examples/shop", "examples/other", "."])
			for (const sha of new Set([
				"head-of-main",
				...(gh.pulls[repository] ?? []).map((p) => p.sha),
			]))
				await seedInspection(host, {
					project: "shop",
					repository,
					directory,
					sha,
				});
	return call<{ problems: string[] }>(app, "POST", "/workspace/sync", {});
};
/** Finish a deploy as its build would: a receipt naming the run, and for a preview its record, made from the run's source unless given. */
async function complete(
	run: Run,
	record = previewOf({
		environment: "production",
		source: requestSource(run.request),
	}),
) {
	await host.records.putCatalog("shop", "fp-1", catalogOf());
	await putStoredReceipt(
		host.records,
		"shop",
		receiptOf({
			stage: run.request.target.name,
			runId: run.id,
			commit: run.request.source.sha,
			documentRevision: documentRevision(run.request.config),
			settingsRevision: run.request.settingsRevision,
		}),
	);
	if (run.request.target.kind === "preview")
		await host.records.putPreview("shop", record);
	runner.finish(buildOf(run), { status: "succeeded" });
	await sync();
}
const runOf = async (id: string) =>
	required((await listRuns()).find((run) => run.id === id));
const deploysOf = async (target: { readonly name: string }) =>
	(await listRuns()).filter(
		(run) =>
			run.request.action === "deploy" &&
			run.request.target.name === target.name,
	);
/** The first sync, with production's deploy finished, so the preview's starts. */
async function started(): Promise<Run> {
	await sync();
	await complete(required((await deploysOf({ name: "production" }))[0]));
	return required((await deploysOf(pr5))[0]);
}
const pointAt = (repository: string, directory: string) =>
	call<{
		project: { repository: string; directory: string };
		sourceChange?: {
			from: unknown;
			to: unknown;
			previews: string[];
			summary: string;
		};
	}>(app, "PUT", "/projects/shop/repository", { repository, directory });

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
	await saveProject({ name: "shop", ...shop });
	await host.records.putConfig("shop", structuredClone(config));
	await readyDatabase(host, "shop", "production", "Shop");
	gh.pulls["acme/shop"] = [{ ...pull }];
});

describe("a project pointed at another source", () => {
	it("deploys its environments again from the new source at the same commit and settings, once", async () => {
		await sync();
		const first = required((await deploysOf({ name: "production" }))[0]);
		expect(first.trigger).toMatchObject({ kind: "push", source: shop });
		// Its snapshot names what it deploys, for a preview it creates to record.
		expect(deploySnapshot(first.id, first.request).source).toEqual(shop);
		await complete(first);
		await sync();
		expect(await deploysOf({ name: "production" })).toHaveLength(1);

		const moved = await pointAt("acme/shop", "./examples/other/");
		expect(moved.status).toBe(200);
		expect(moved.body.project.directory).toBe("examples/other");
		expect(moved.body.sourceChange).toMatchObject({
			from: shop,
			to: { repository: "acme/shop", directory: "examples/other" },
		});
		await sync();
		await sync();
		const after = await deploysOf({ name: "production" });
		// One new request, of the same commit and settings, from the new directory.
		expect(after).toHaveLength(2);
		expect(after[0]?.request.source).toMatchObject({
			directory: "examples/other",
			sha: first.request.source.sha,
		});
		expect(after[0]?.request.settingsRevision).toBe(
			first.request.settingsRevision,
		);
		// Saving the same source again is no change.
		expect(
			(await pointAt("acme/shop", "examples/other")).body.sourceChange,
		).toBe(undefined);
	});

	it("does not deploy another repository's pull request of the same number to a preview made from the old one, and removes that preview when its own pull request closes", async () => {
		const first = await started();
		await complete(first);
		const record = required(await host.records.getPreview("shop", "pr-5"));
		expect(previewSource(record)).toEqual({ kind: "known", source: shop });

		const moved = await pointAt("acme/site", ".");
		expect(moved.body.sourceChange?.previews).toEqual(["pr-5"]);
		expect(moved.body.sourceChange?.summary).toMatch(
			/Previews pr-5 were made from acme\/shop \(examples\/shop\)/u,
		);
		gh.pulls["acme/site"] = [
			{
				...pull,
				sha: "site-commit",
				url: "https://github.com/acme/site/pull/5",
			},
		];
		const result = await sync();
		// Nothing of acme/site's pull request 5 is deployed to acme/shop's preview pr-5.
		expect((await deploysOf(pr5)).map((run) => run.id)).toEqual([first.id]);
		expect(result.body.problems).toEqual(
			expect.arrayContaining([
				expect.stringMatching(
					/Preview pr-5 of production was made from acme\/shop \(examples\/shop\), so nothing from acme\/site deploys to it/u,
				),
			]),
		);
		const page = await call<{ problems: string[] }>(
			app,
			"GET",
			"/projects/shop/pulls/5",
		);
		expect(page.body.problems).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/was made from acme\/shop/u),
			]),
		);
		const forced = await call<{ error: { message: string } }>(
			app,
			"POST",
			"/projects/shop/pulls/5/deploy",
		);
		expect(forced.status).toBe(422);
		expect(forced.body.error.message).toMatch(/was made from acme\/shop/u);

		// Production deploys the new source (its own test above); let it finish so the removal can start.
		await complete(required((await deploysOf({ name: "production" }))[0]));
		// acme/shop's own pull request 5 closes: its preview is removed with its own inputs.
		gh.pulls["acme/shop"] = [{ ...pull, state: "closed" }];
		await sync();
		const removal = required((await listRuns())[0]);
		expect(removal).toMatchObject({
			trigger: { kind: "closed", number: 5, follows: first.id },
			request: {
				action: "destroy",
				target: pr5,
				source: { repository: "acme/shop", directory: "examples/shop" },
			},
		});
		await sync();
		expect(
			(await listRuns()).filter((run) => run.request.action === "destroy"),
		).toHaveLength(1);

		// Once it is gone, acme/site's pull request 5 gets a preview of its own.
		await host.records.deleteReceipt("shop", "pr-5");
		await host.records.deletePreview("shop", "pr-5");
		runner.finish(buildOf(removal), { status: "succeeded" });
		await sync();
		const site = required((await deploysOf(pr5))[0]);
		expect(site).toMatchObject({
			trigger: { kind: "pull", number: 5, source: { repository: "acme/site" } },
			request: { source: { repository: "acme/site", sha: "site-commit" } },
		});
	});

	it("keeps deploying a preview whose record names the project's source, and refuses one whose record names another", async () => {
		const first = await started();
		await complete(
			first,
			previewOf({
				environment: "production",
				source: { repository: "ACME/shop", directory: "examples/shop/" },
			}),
		);
		gh.pulls["acme/shop"] = [{ ...pull, sha: "commit-two" }];
		await sync();
		expect((await deploysOf(pr5)).map((run) => run.request.source.sha)).toEqual(
			["commit-two", "commit-one"],
		);
		// The same preview record, made from another directory of the same repository.
		await host.records.putPreview(
			"shop",
			previewOf({
				environment: "production",
				source: { repository: "acme/shop", directory: "examples/other" },
			}),
		);
		gh.pulls["acme/shop"] = [{ ...pull, sha: "commit-three" }];
		const result = await sync();
		expect((await deploysOf(pr5)).map((run) => run.request.source.sha)).toEqual(
			["commit-two", "commit-one"],
		);
		expect(result.body.problems).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/was made from acme\/shop \(examples\/other\)/u),
			]),
		);
	});

	it("holds a preview whose source nothing says unresolved: no pull request deploys to it, and an operator can remove it", async () => {
		// A record that does not say its source (as the local CLI may write).
		await host.records.putPreview(
			"shop",
			previewOf({ environment: "production", sha: "commit-one" }),
		);
		const result = await sync();
		expect(await deploysOf(pr5)).toEqual([]);
		expect(result.body.problems).toEqual(
			expect.arrayContaining([
				expect.stringMatching(
					/Preview pr-5 of production does not record which repository and directory it was made from/u,
				),
			]),
		);
		const removed = await call(
			app,
			"POST",
			"/projects/shop/previews/pr-5/remove",
			{
				confirm: "pr-5",
			},
		);
		expect(removed.status).toBe(200);
		const removal = required((await listRuns())[0]);
		expect(removal.request).toMatchObject({ action: "destroy", target: pr5 });
	});

	it("lists a preview left with only a footprint under its base, and an operator can remove it", async () => {
		// A build that outlived its run applied after pr-5 was removed: only its footprint is left.
		await host.records.putFootprint("shop", {
			target: pr5,
			attempt: "run-stalled",
			at: "2026-11-17T10:00:00.000Z",
			instances: [],
		});
		const listed = await call<{ previews: Preview[] }>(
			app,
			"GET",
			"/projects/shop/environments/production/previews",
		);
		expect(listed.body.previews).toEqual([
			expect.objectContaining({
				name: "pr-5",
				environment: "production",
				origin: "manual",
				expired: true,
				problems: expect.arrayContaining([
					expect.stringMatching(
						/A deploy of pr-5 \(run-stalled, .+\) did not complete/u,
					),
				]),
			}),
		]);
		const removed = await call(
			app,
			"POST",
			"/projects/shop/previews/pr-5/remove",
			{ confirm: "pr-5" },
		);
		expect(removed.status).toBe(200);
		const removal = required((await listRuns())[0]);
		expect(removal.request).toMatchObject({
			action: "destroy",
			origin: "manual",
			target: pr5,
		});
	});

	it("holds a record that does not say its source unresolved, and reads one that does", () => {
		expect(previewSource(previewOf({ environment: "production" }))).toEqual({
			kind: "unresolved",
		});
		expect(
			previewSource(previewOf({ environment: "production", source: shop })),
		).toEqual({ kind: "known", source: shop });
	});
});

describe("a preview's source is checked when its deploy starts, not only when it is queued", () => {
	const other = { repository: "acme/shop", directory: "examples/other" };
	/** Finish whichever production deploy is running, so the project's next run starts. */
	const finishProduction = async () => {
		const running = (await deploysOf({ name: "production" })).find(
			(run) => run.status === "running",
		);
		if (running) await complete(running);
	};

	it("refuses a second deploy of another source to a preview the first created, in configuration, with no build started", async () => {
		gh.pulls["acme/shop"] = [];
		await sync();
		await finishProduction();
		const config = structuredClone(
			required(await host.records.getConfig("shop")),
		);
		const request = (directory: string): PullDeploy => ({
			project: "shop",
			action: "deploy",
			origin: "pr",
			target: pr5,
			config,
			settingsRevision: "by-hand",
			source: {
				repository: "acme/shop",
				directory,
				sha: "head-of-main",
				branch: "feature/shop",
				number: 5,
				installationId: 77,
			},
		});
		// Neither finds a record when it is queued: both are admitted.
		const first = await submit(request("examples/shop"));
		const second = await submit(request("examples/other"));
		await sync();
		const built = await runOf(first.id);
		expect(built.status).toBe("running");
		await complete(
			built,
			previewOf({ environment: "production", source: shop }),
		);
		const starts = runner.starts.length;
		await sync();
		const refused = await runOf(second.id);
		expect(refused).toMatchObject({ status: "failed", phase: "configuration" });
		expect(refused.status === "failed" && refused.buildId).toBeFalsy();
		expect(refused.status === "failed" && refused.error).toMatch(
			/Preview pr-5 of production was made from acme\/shop \(examples\/shop\), so nothing from acme\/shop \(examples\/other\) deploys to it/u,
		);
		expect(runner.starts.slice(starts).map((start) => start.job)).not.toContain(
			second.id,
		);
		expect((await host.records.getPreview("shop", "pr-5"))?.source).toEqual(
			shop,
		);
		expect((await host.records.getReceipt("shop", "pr-5"))?.runId).toBe(
			first.id,
		);
	});

	it("when the project moves while its preview's first deploy runs: that deploy makes the preview, the new source's is refused before building, and the preview is removed from its own source", async () => {
		const first = await started();
		expect(first.status).toBe("running");
		// Pointed at another directory of the same repository before the first deploy wrote the record.
		await pointAt("acme/shop", "examples/other");
		await sync();
		const queued = required(
			(await deploysOf(pr5)).find((run) => run.id !== first.id),
		);
		expect(queued).toMatchObject({
			status: "queued",
			request: { source: { directory: "examples/other" } },
		});
		// The first deploy makes the preview from its own source.
		await complete(
			first,
			previewOf({ environment: "production", source: shop }),
		);
		for (let pass = 0; pass < 3; pass++) {
			await finishProduction();
			await sync();
		}
		const refused = await runOf(queued.id);
		expect(refused).toMatchObject({ status: "failed", phase: "configuration" });
		expect(refused.status === "failed" && refused.buildId).toBeFalsy();
		expect(runner.starts.map((start) => start.job)).not.toContain(queued.id);
		// The preview is still the first deploy's: its record, and its current receipt.
		expect((await host.records.getPreview("shop", "pr-5"))?.source).toEqual(
			shop,
		);
		expect((await host.records.getReceipt("shop", "pr-5"))?.runId).toBe(
			first.id,
		);
		// Its own pull request (acme/shop #5) closes: it is removed from the source it was made from.
		const record = required(await host.records.getPreview("shop", "pr-5"));
		expect(
			removalInputs(await listRuns(), "shop", record)?.source,
		).toMatchObject(shop);
		gh.pulls["acme/shop"] = [{ ...pull, state: "closed" }];
		await sync();
		const removal = required(
			(await listRuns()).find((run) => run.request.action === "destroy"),
		);
		expect(removal).toMatchObject({
			trigger: { kind: "closed", number: 5, follows: first.id },
			request: { action: "destroy", target: pr5, source: shop },
		});
	});

	it("does not start a pull request's deploy queued from the project's old source", async () => {
		await sync();
		const production = required((await deploysOf({ name: "production" }))[0]);
		const old = required((await deploysOf(pr5))[0]);
		expect(old.status).toBe("queued");
		const moved = await pointAt("acme/shop", "examples/other");
		expect(moved.body.sourceChange?.summary).toMatch(
			/One automatic deploy queued from the source before will not run/u,
		);
		await sync();
		await complete(production);
		for (let pass = 0; pass < 3; pass++) {
			await finishProduction();
			await sync();
		}
		const refused = await runOf(old.id);
		expect(refused).toMatchObject({ status: "failed", phase: "configuration" });
		expect(refused.status === "failed" && refused.error).toMatch(
			/Project shop now deploys acme\/shop \(examples\/other\); this pull request's deploy was queued from acme\/shop \(examples\/shop\) before that changed, so it does not run/u,
		);
		expect(runner.starts.map((start) => start.job)).not.toContain(old.id);
		// The new source's deploy of the pull request makes the preview.
		const current = required(
			(await deploysOf(pr5)).find((run) => run.id !== old.id),
		);
		expect(current.request.source).toMatchObject(other);
		expect(current.status).toBe("running");
	});

	it("finds a build whose acceptance is unknown by the run's id, without checking it again", async () => {
		await sync();
		const queued = required((await deploysOf(pr5))[0]);
		// The executor accepts its build, but the answer is lost: it may have started.
		const start = runner.start.bind(runner);
		let unreachable = true;
		runner.start = async (input) => {
			const started = await start(input);
			if (unreachable && input.job === queued.id)
				throw new Error("connection reset");
			return started;
		};
		// Nor can the executor say yet whether it did.
		runner.findUnknown = "listing failed";
		await complete(required((await deploysOf({ name: "production" }))[0]));
		expect(await runOf(queued.id)).toMatchObject({
			status: "running",
			recovering: expect.stringContaining("listing failed"),
		});
		// Its project moves meanwhile: the build may be running, so the run is not failed now.
		await pointAt("acme/shop", "examples/other");
		unreachable = false;
		runner.findUnknown = undefined;
		await sync();
		const recovered = await runOf(queued.id);
		expect(recovered.status).toBe("running");
		expect(recovered.status === "running" && recovered.buildId).toBe(
			buildOf(recovered),
		);
		expect(runner.finds).toContain(queued.id);
	});

	it("checks a start again once its build is shown not to exist", async () => {
		await sync();
		const queued = required((await deploysOf(pr5))[0]);
		// Starting its build fails before the executor accepts anything.
		const start = runner.start.bind(runner);
		let unreachable = true;
		runner.start = async (input) => {
			if (unreachable && input.job === queued.id)
				throw new Error("connection reset");
			return start(input);
		};
		await complete(required((await deploysOf({ name: "production" }))[0]));
		expect(await runOf(queued.id)).toMatchObject({
			status: "running",
			recovering: "connection reset",
		});
		await pointAt("acme/shop", "examples/other");
		unreachable = false;
		await sync();
		// No build of it exists: it starts afresh, checked as any start is, and is refused.
		expect(await runOf(queued.id)).toMatchObject({
			status: "failed",
			phase: "configuration",
		});
		expect(runner.starts.map((start) => start.job)).not.toContain(queued.id);
	});

	it("never removes a preview with a run that failed before building, or one of another source, whatever their order", async () => {
		const first = await started();
		await complete(
			first,
			previewOf({ environment: "production", source: shop }),
		);
		const record = required(await host.records.getPreview("shop", "pr-5"));
		const built = await runOf(first.id);
		const refusedOther = {
			...built,
			id: "refused-other",
			status: "failed",
			phase: "configuration",
			error: "refused",
			finishedAt: "2026-09-02T10:00:00.000Z",
			buildId: undefined,
			request: {
				...built.request,
				source: { ...built.request.source, ...other },
			},
		} as unknown as Run;
		const builtOther = {
			...refusedOther,
			id: "built-other",
			buildId: "build-x",
		} as unknown as Run;
		const refusedOwn = {
			...refusedOther,
			id: "refused-own",
			request: built.request,
		} as unknown as Run;
		for (const runs of [
			[refusedOther, built],
			[refusedOwn, refusedOther, built],
			[builtOther, refusedOwn, built],
		])
			expect(removalInputs(runs, "shop", record)?.source).toMatchObject(shop);
		// Nothing of its own source that ran: none is taken from another.
		expect(removalInputs([builtOther, refusedOwn], "shop", record)).toBe(
			undefined,
		);
	});
});

describe("a worker pass near the end of its lease", () => {
	it("claims no queued deploy or resource job", async () => {
		await sync();
		const production = required((await deploysOf({ name: "production" }))[0]);
		const next = required((await deploysOf(pr5))[0]);
		expect(next.status).toBe("queued");
		// Production's build ends, so the project is free; the pass is past its last claim.
		runner.finish(buildOf(production), { status: "failed", error: "x" });
		const { refreshRuns } = await import("../deploys/runs.ts");
		const { refreshResourceJobs } = await import("../resources/jobs.ts");
		await refreshRuns(0);
		await refreshResourceJobs(new Set(), 0);
		expect((await runOf(next.id)).status).toBe("queued");
		await refreshRuns();
		expect((await runOf(next.id)).status).toBe("running");
	});
});
