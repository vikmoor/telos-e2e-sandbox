import { type ConfigDocument, filedAt, type Target } from "telos/platform";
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
import {
	deploymentSettingsRevision,
	documentRevision,
} from "../config/settings.ts";
import { connections, githubStore } from "../connections/store.ts";
import {
	destroyRequest,
	listRuns,
	type PullDeploy,
	pullRun,
	type Run,
	submit,
	triggerProblem,
} from "../deploys/runs.ts";
import { saveProject } from "../projects/projects.ts";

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
			previews: { ttl: "7d" },
		},
		staging: {
			branch: "develop",
			deploy: "manual",
			provider: { aws: { region: "us-east-2" } },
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
const sync = async () => {
	for (const sha of new Set([
		"head-of-main",
		"head-of-develop",
		...Object.values(gh.heads),
		...(gh.pulls["acme/shop"] ?? []).map((p) => p.sha),
	]))
		await seedInspection(host, {
			project: "shop",
			repository: "acme/shop",
			directory: "examples/shop",
			sha,
		});
	return call<{ problems: string[] }>(app, "POST", "/workspace/sync", {});
};
/** Finish a deploy as its build would: a receipt naming the run, and the preview's record. */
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
			settingsRevision: run.request.settingsRevision,
		}),
	);
	if (run.request.target.kind === "preview")
		await host.records.putPreview(
			"shop",
			// As the worker records it: where it was made from, from the run's snapshot.
			previewOf({
				environment: run.request.target.environment,
				source: { repository: "acme/shop", directory: "examples/shop" },
			}),
		);
	runner.finish(buildOf(run), { status: "succeeded" });
	await sync();
}
/** Finish a removal as its build would: the receipt and the preview's record are gone. */
async function removed(run: Run) {
	await host.records.deleteReceipt("shop", run.request.target.name);
	await host.records.deletePreview("shop", run.request.target.name);
	runner.finish(buildOf(run), { status: "succeeded" });
	await sync();
}
const previewOn = (environment: string) =>
	({ kind: "preview", name: "pr-5", environment }) as const;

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
	await readyDatabase(host, "shop", "staging", "Shop");
	gh.pulls["acme/shop"] = [{ ...pull }];
});

describe("a run's trigger pairs with its request", () => {
	it("refuses a push that would remove a preview, at compile time and when it runs", async () => {
		await sync();
		const [first] = await listRuns();
		const request = required(first).request;
		const push = {
			kind: "push",
			environment: "production",
			sha: "commit-one",
			revision: "r",
		} as const;
		// @ts-expect-error A push only ever deploys an environment's branch.
		const refused = submit(destroyRequest(request), push);
		await expect(refused).rejects.toThrow(
			/A push trigger cannot remove preview pr-5/u,
		);
		// A pull request's trigger restating another commit than its request's.
		const [deploy, trigger] = pullRun(request as PullDeploy, { revision: "r" });
		expect(triggerProblem(deploy, trigger)).toBeUndefined();
		await expect(submit(deploy, { ...trigger, sha: "other" })).rejects.toThrow(
			/A pull trigger cannot deploy preview pr-5/u,
		);
		expect(
			triggerProblem(destroyRequest(deploy), {
				kind: "expired",
				preview: "pr-6",
				expiresAt: "x",
			}),
		).toMatch(/expired trigger cannot remove preview pr-5/u);
		expect(await listRuns()).toHaveLength(1);
	});

	it("refuses a pull request's trigger for a preview not named after it", async () => {
		await sync();
		const request = required((await listRuns())[0]).request as PullDeploy;
		const [deploy, trigger] = pullRun(request, { revision: "r" });
		const closed = { kind: "closed", number: 5, follows: "run" } as const;
		expect(triggerProblem(deploy, trigger)).toBeUndefined();
		expect(triggerProblem(destroyRequest(deploy), closed)).toBeUndefined();
		const misnamed = {
			...deploy,
			target: { ...deploy.target, name: "pr-6" },
		};
		expect(triggerProblem(misnamed, trigger)).toMatch(
			/A pull trigger cannot deploy preview pr-6/u,
		);
		expect(triggerProblem(destroyRequest(misnamed), closed)).toMatch(
			/A closed trigger cannot remove preview pr-6/u,
		);
	});
});

describe("a pull request retargeted to another environment's branch", () => {
	it("removes the preview from its old base, then deploys it as a new preview of the new one", async () => {
		await sync();
		const first = required((await listRuns())[0]);
		expect(first.request.target).toEqual(previewOn("production"));
		await complete(first);
		expect(await host.records.getPreview("shop", "pr-5")).toMatchObject({
			environment: "production",
		});

		gh.pulls["acme/shop"] = [{ ...pull, base: "develop" }];
		const page = await call<{ problems: string[] }>(
			app,
			"GET",
			"/projects/shop/pulls/5",
		);
		expect(page.body.problems).toEqual([
			expect.stringMatching(
				/belongs to environment production; this pull request now targets staging/u,
			),
		]);
		// Asking for a deploy by hand is refused, and queues the removal.
		const forced = await call<{ error: { message: string } }>(
			app,
			"POST",
			"/projects/shop/pulls/5/deploy",
		);
		expect(forced.status).toBe(422);
		expect(forced.body.error.message).toMatch(/It is removed first/u);
		await sync();
		const removal = required((await listRuns())[0]);
		expect(removal).toMatchObject({
			trigger: { kind: "closed", number: 5, follows: first.id },
			request: {
				action: "destroy",
				target: previewOn("production"),
				settingsRevision: first.request.settingsRevision,
			},
		});
		// Nothing is deployed on the new base while the old preview exists, and the removal is queued once.
		await sync();
		expect(
			(await listRuns()).filter(
				(run) =>
					run.request.action === "deploy" &&
					run.request.target.kind === "preview" &&
					run.request.target.environment === "staging",
			),
		).toEqual([]);
		expect(
			(await listRuns()).filter((run) => run.request.action === "destroy"),
		).toHaveLength(1);

		// A retry of the old deploy would deploy onto the base the preview had: it is not the latest attempt, so it is refused.
		await removed(removal);
		const next = required((await listRuns())[0]);
		expect(next).toMatchObject({
			trigger: { kind: "pull", number: 5, reopened: removal.id },
			request: {
				action: "deploy",
				target: previewOn("staging"),
				settingsRevision: deploymentSettingsRevision(
					config,
					previewOn("staging"),
				),
			},
		});
		await complete(next);
		expect(await host.records.getPreview("shop", "pr-5")).toMatchObject({
			environment: "staging",
		});
		const retry = await call<{ error: { message: string } }>(
			app,
			"POST",
			`/projects/shop/deploys/${first.id}/retry`,
		);
		expect(retry.status).toBe(409);
		expect(retry.body.error.message).toMatch(
			/A newer attempt for preview pr-5 is on record.*Request preview/u,
		);
	});

	it("does not review a pull request whose base no environment follows", async () => {
		gh.pulls["acme/shop"] = [{ ...pull, base: "unknown" }];
		const page = await call<{ ready: boolean; settingsRevision: unknown }>(
			app,
			"GET",
			"/projects/shop/pulls/5",
		);
		expect(page.body).toMatchObject({ ready: false, settingsRevision: null });
	});
});

describe("a preview blocked for repair", () => {
	it("refuses deploys, says why on the preview, and is still removed", async () => {
		await sync();
		const first = required((await listRuns())[0]);
		await complete(first);
		// An earlier Telos deployed it on staging's settings under production's name.
		await host.records.putResource("shop", {
			...(await readyDatabase(host, "shop", "staging", "Shop")),
			owner: previewOn("staging"),
		});
		const page = await call<{ preview: { problems: string[] } }>(
			app,
			"GET",
			"/projects/shop/previews/pr-5",
		);
		expect(page.body.preview.problems).toEqual([
			expect.stringMatching(
				/recorded as a preview of production, but database Shop .* belongs to staging. It is blocked for repair/u,
			),
		]);
		const forced = await call<{ error: { message: string } }>(
			app,
			"POST",
			"/projects/shop/pulls/5/deploy",
		);
		expect(forced.status).toBe(422);
		expect(forced.body.error.message).toMatch(/blocked for repair/u);
		// A new head is not deployed on it either; the pass goes on and reports it.
		gh.pulls["acme/shop"] = [{ ...pull, sha: "commit-two" }];
		const result = await sync();
		expect(
			(await listRuns()).filter((run) => run.request.action === "deploy"),
		).toHaveLength(1);
		expect(result.body.problems).toEqual([
			expect.stringMatching(
				/^shop: Preview pr-5 is recorded as a preview of production/u,
			),
		]);
		gh.pulls["acme/shop"] = [{ ...pull, state: "closed" }];
		await sync();
		expect((await listRuns())[0]).toMatchObject({
			trigger: { kind: "closed" },
			request: { action: "destroy", target: previewOn("production") },
		});
	});
});

describe("the inputs that remove a preview", () => {
	it("are kept past 100 later runs for a preview whose first deploy failed, which then expires and is removed", async () => {
		await sync();
		const first = required((await listRuns())[0]);
		// Its record was written before the deploy failed.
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
		runner.finish(buildOf(first), { status: "failed", error: "boom" });
		// Keep it from expiring until history has moved on.
		await host.records.putPreview(
			"shop",
			previewOf({
				source: madeFrom,
				environment: "production",
				expiresAt: "2099-01-01T00:00:00Z",
			}),
		);
		await sync();
		expect((await listRuns())[0]).toMatchObject({
			status: "failed",
			reported: true,
		});
		const raw = JSON.parse(
			(await host.secrets.get("telos-console", "deploys", "RunsV3")) ?? "[]",
		) as Run[];
		/** Stored JSON: a later run in the stored shape, made from the first. */
		const later = Array.from(
			{ length: 120 },
			(_, index): Record<string, unknown> => ({
				...raw[0],
				id: `later-${index}`,
				request: {
					...raw[0]?.request,
					target: { kind: "environment", name: "staging" },
					origin: "manual",
				},
				trigger: { kind: "manual" },
				status: "succeeded",
				phase: undefined,
				finishedAt: "2026-01-01T00:00:00.000Z",
				reported: true,
			}),
		);
		await host.secrets.set(
			"telos-console",
			"deploys",
			"RunsV3",
			JSON.stringify([...later, ...raw]),
		);
		await host.records.putPreview(
			"shop",
			previewOf({
				source: madeFrom,
				environment: "production",
				expiresAt: "2025-01-01T00:00:00Z",
			}),
		);
		const result = await sync();
		const runs = await listRuns();
		expect(result.body.problems).toEqual([]);
		// The failed first deploy was kept past the newest 100 runs; the removal made from it now holds its inputs.
		expect(runs.some((run) => run.id === first.id)).toBe(false);
		expect(runs[0]).toMatchObject({
			trigger: { kind: "expired", preview: "pr-5" },
			request: {
				action: "destroy",
				target: previewOn("production"),
				source: { sha: "commit-one" },
			},
		});
	});

	it("when none are on record, are rebuilt only when the receipt proves the settings, and are otherwise reported", async () => {
		gh.pulls["acme/shop"] = [];
		await host.records.putPreview(
			"shop",
			previewOf({
				environment: "production",
				expiresAt: "2025-01-01T00:00:00Z",
				source: { repository: "acme/shop", directory: "examples/shop" },
			}),
		);
		const result = await sync();
		expect(result.body.problems).toEqual([
			"shop: Preview pr-5 of production is not removed automatically (on its pull request's closing or expiry): no deploy of it is on record, and its receipt does not prove the settings it was deployed with. To remove it, remove preview pr-5 on its page in Telos Console (Remove preview); that removal runs with production's current settings, from the head of branch main.",
		]);
		expect(await listRuns()).toEqual([]);
		const page = await call<{ preview: { problems: string[] } }>(
			app,
			"GET",
			"/projects/shop/previews/pr-5",
		);
		expect(page.body.preview.problems).toEqual([
			expect.stringMatching(/is not removed automatically/u),
		]);
		// A receipt from settings that no longer hold proves nothing.
		await putStoredReceipt(
			host.records,
			"shop",
			receiptOf({
				stage: "pr-5",
				runId: "gone",
				commit: "commit-one",
				settingsRevision: "f".repeat(64),
			}),
		);
		await sync();
		expect(await listRuns()).toEqual([]);
		// One from today's settings is what it was deployed with.
		await putStoredReceipt(
			host.records,
			"shop",
			receiptOf({
				stage: "pr-5",
				runId: "gone",
				commit: "commit-one",
				settingsRevision: deploymentSettingsRevision(
					config,
					previewOn("production"),
				),
			}),
		);
		expect((await sync()).body.problems).toEqual([]);
		expect((await listRuns())[0]).toMatchObject({
			trigger: { kind: "expired", preview: "pr-5" },
			request: {
				action: "destroy",
				origin: "pr",
				target: previewOn("production"),
				source: {
					repository: "acme/shop",
					directory: "examples/shop",
					sha: "commit-one",
					number: 5,
				},
			},
		});
	});
});

describe("an operator's removal of a preview", () => {
	const remove = (confirm: string) =>
		call<{
			deploy: { id: string; trigger?: unknown };
			error: { message: string };
		}>(app, "POST", "/projects/shop/previews/pr-5/remove", { confirm });
	/** A preview none of whose runs are kept, whose receipt proves nothing, holding an instance of its own. */
	const stranded = async () => {
		gh.pulls["acme/shop"] = [];
		await host.records.putPreview(
			"shop",
			previewOf({
				environment: "production",
				sha: "commit-one",
				source: { repository: "acme/shop", directory: "examples/shop" },
			}),
		);
		await putStoredReceipt(
			host.records,
			"shop",
			receiptOf({
				stage: "pr-5",
				runId: "gone",
				commit: "commit-one",
				settingsRevision: "f".repeat(64),
			}),
		);
		await readyDatabase(host, "shop", "pr-5", "Shop", {
			owner: previewOn("production"),
		});
	};

	it("removes a preview the console would not, after which its base can be removed", async () => {
		// Production is deployed through the console, so it can be removed later.
		gh.pulls["acme/shop"] = [];
		const deployed = await call<{ deploy: { id: string } }>(
			app,
			"POST",
			"/projects/shop/environments/production/deploy",
		);
		await sync();
		await complete(
			required(
				(await listRuns()).find((r) => r.id === deployed.body.deploy.id),
			),
		);
		await stranded();
		// Closing and expiry do not rebuild it without proof; they say how it is removed.
		const blocked = await sync();
		expect(blocked.body.problems).toEqual([
			expect.stringMatching(/is not removed automatically.*Remove preview/u),
		]);
		expect(await listRuns()).toHaveLength(1);
		const base = await call<{ error: { message: string } }>(
			app,
			"POST",
			"/projects/shop/environments/production/destroy",
		);
		expect(base.body.error.message).toMatch(
			/Remove this environment's previews first/u,
		);
		// A name typed wrong removes nothing.
		expect((await remove("pr-6")).status).toBe(422);
		const asked = await remove("pr-5");
		expect(asked.status).toBe(200);
		const run = required((await listRuns())[0]);
		expect(run.id).toBe(asked.body.deploy.id);
		expect(run).toMatchObject({
			status: "queued",
			trigger: { kind: "manual" },
			request: {
				action: "destroy",
				origin: "pr",
				target: previewOn("production"),
				settingsRevision: deploymentSettingsRevision(
					config,
					previewOn("production"),
				),
				source: {
					repository: "acme/shop",
					directory: "examples/shop",
					sha: "commit-one",
					number: 5,
				},
			},
		});
		// Asking again while it is queued is the same removal.
		expect((await remove("pr-5")).body.deploy.id).toBe(run.id);
		await sync();
		// The build removes the preview, its instances, and its record (`destroyStage`).
		await host.records.deleteResource("shop", "pr-5", "database", "Shop");
		await removed(required((await listRuns()).find((r) => r.id === run.id)));
		expect(await host.records.getPreview("shop", "pr-5")).toBeUndefined();
		const gone = await call<{ deploy: { action: string } }>(
			app,
			"POST",
			"/projects/shop/environments/production/destroy",
		);
		expect(gone.status).toBe(200);
		expect(gone.body.deploy.action).toBe("destroy");
	});

	it("removes a preview blocked for repair the same way", async () => {
		await stranded();
		// An earlier Telos made it an instance on staging's settings under its name.
		await host.records.putResource("shop", {
			...(await readyDatabase(host, "shop", "staging", "Shop")),
			name: "Ledger",
			owner: previewOn("staging"),
		});
		const page = await call<{ preview: { problems: string[] } }>(
			app,
			"GET",
			"/projects/shop/previews/pr-5",
		);
		expect(page.body.preview.problems).toEqual([
			expect.stringMatching(/blocked for repair/u),
			expect.stringMatching(/is not removed automatically/u),
		]);
		expect((await remove("pr-5")).status).toBe(200);
		expect((await listRuns())[0]).toMatchObject({
			trigger: { kind: "manual" },
			request: { action: "destroy", target: previewOn("production") },
		});
	});

	it("takes the newest frozen settings of its base when the current ones no longer configure it", async () => {
		await sync();
		const first = required((await listRuns())[0]);
		await complete(first);
		// Its deploy was made on settings that held production; they are gone now, and its runs with them.
		await host.secrets.set("telos-console", "deploys", "RunsV3", "[]");
		const { production: _gone, ...rest } = config.environments;
		await host.records.putConfig("shop", { version: 5, environments: rest });
		const staging = await call<{ deploy: { id: string } }>(
			app,
			"POST",
			"/projects/shop/environments/staging/deploy",
		);
		expect(staging.status).toBe(200);
		gh.pulls["acme/shop"] = [];
		const page = await call<{ preview: { problems: string[] } }>(
			app,
			"GET",
			"/projects/shop/previews/pr-5",
		);
		// Nothing configures production now, and no run that did is kept.
		expect(page.body.preview.problems).toEqual([
			expect.stringMatching(
				/^Preview pr-5 of production cannot be removed: .*the settings of environment production.*Configure production again in the project's settings, with the provider it had\. Then remove it on its page \(Remove preview\)\.$/u,
			),
		]);
		expect(page.body.preview.problems[0]).not.toMatch(/telos destroy/u);
		const refused = await remove("pr-5");
		expect(refused.status).toBe(422);
		expect(refused.body.error.message).toBe(page.body.preview.problems[0]);
		// A run frozen with settings that held production is enough.
		await submit(
			destroyRequest({
				...first.request,
				target: { kind: "environment", name: "production" },
				origin: "manual",
			}),
		);
		const asked = await remove("pr-5");
		expect(asked.status).toBe(200);
		expect(
			(await listRuns()).find((run) => run.id === asked.body.deploy.id),
		).toMatchObject({
			trigger: { kind: "manual" },
			request: {
				action: "destroy",
				target: previewOn("production"),
				config: first.request.config,
				settingsRevision: deploymentSettingsRevision(
					config,
					previewOn("production"),
				),
				// Its record names no commit: the head of the branch the frozen settings give production.
				source: { sha: "head-of-main", number: 5 },
			},
		});
	});

	it("says what is missing, and names no command, when the project has no repository", async () => {
		await stranded();
		// A record that does not say its source: the removal runs from the project's repository.
		await host.records.putPreview(
			"shop",
			previewOf({ environment: "production", sha: "commit-one" }),
		);
		await saveProject({ name: "shop" } as never);
		const refused = await remove("pr-5");
		expect(refused.status).toBe(422);
		expect(refused.body.error.message).toMatch(
			/cannot be removed: .*the project's repository, which the removal runs from: set it in the project's Settings/u,
		);
		expect(refused.body.error.message).not.toMatch(/telos destroy/u);
	});

	it("removes a preview with the source it was made from, whatever the project names now", async () => {
		await stranded();
		await saveProject({ name: "shop", repository: "acme/site" });
		const removed = await remove("pr-5");
		expect(removed.status).toBe(200);
		expect((await listRuns())[0]?.request.source).toMatchObject({
			repository: "acme/shop",
			directory: "examples/shop",
			sha: "commit-one",
		});
	});
});

describe("a pull request closed after its preview is gone", () => {
	/** The runs as stored, and the comments posted on pull request 5, to compare before and after the closing. */
	const observed = async () => ({
		runs: (await listRuns()).map((run) => ({
			id: run.id,
			status: run.status,
		})),
		comments: JSON.stringify(gh.comments),
	});
	const close = async () => {
		const before = await observed();
		gh.pulls["acme/shop"] = [{ ...pull, state: "closed" }];
		await sync();
		await sync();
		expect(await observed()).toEqual(before);
		expect(
			(await listRuns()).filter((run) => run.request.action === "destroy"),
		).not.toContainEqual(expect.objectContaining({ status: "failed" }));
	};

	it("queues nothing when the preview expired and was removed", async () => {
		await sync();
		const first = required((await listRuns())[0]);
		await complete(first);
		await host.records.putPreview(
			"shop",
			previewOf({
				environment: "production",
				expiresAt: "2025-01-01T00:00:00Z",
				source: { repository: "acme/shop", directory: "examples/shop" },
			}),
		);
		await sync();
		const expiry = required((await listRuns())[0]);
		expect(expiry.trigger).toMatchObject({ kind: "expired" });
		await removed(expiry);
		expect(await host.records.getPreview("shop", "pr-5")).toBeUndefined();
		await close();
	});

	it("queues nothing when its only deploy failed before any build", async () => {
		// The base's database is not ready, so the deploy fails while its settings are checked.
		await readyDatabase(host, "shop", "production", "Shop", {
			status: "failed",
			during: "provision",
			error: "boom",
		});
		await sync();
		const first = required((await listRuns())[0]);
		expect(first).toMatchObject({ status: "failed", phase: "configuration" });
		expect(await host.records.getPreview("shop", "pr-5")).toBeUndefined();
		await close();
	});

	it("queues nothing when an operator removed it", async () => {
		await sync();
		await complete(required((await listRuns())[0]));
		const removal = await call<{ deploy: { id: string } }>(
			app,
			"POST",
			"/projects/shop/previews/pr-5/remove",
			{ confirm: "pr-5" },
		);
		expect(removal.status).toBe(200);
		await sync();
		await removed(
			required(
				(await listRuns()).find((run) => run.id === removal.body.deploy.id),
			),
		);
		expect(await host.records.getPreview("shop", "pr-5")).toBeUndefined();
		await close();
	});

	it("still removes a preview left with only its instances", async () => {
		await sync();
		const first = required((await listRuns())[0]);
		await complete(first);
		await readyDatabase(host, "shop", "pr-5", "Shop", {
			owner: previewOn("production"),
		});
		// Its record and receipt are gone; its own instance is not.
		await host.records.deleteReceipt("shop", "pr-5");
		await host.records.deletePreview("shop", "pr-5");
		gh.pulls["acme/shop"] = [{ ...pull, state: "closed" }];
		await sync();
		expect((await listRuns())[0]).toMatchObject({
			trigger: { kind: "closed", number: 5, follows: first.id },
			request: { action: "destroy", target: previewOn("production") },
		});
	});
});

describe("a failed removal of a preview that is gone", () => {
	it("is not kept past the newest 100 runs once the preview no longer exists", async () => {
		await sync();
		const first = required((await listRuns())[0]);
		await complete(first);
		gh.pulls["acme/shop"] = [{ ...pull, state: "closed" }];
		await sync();
		const removal = required((await listRuns())[0]);
		// Its record and receipt were removed, but the removal failed after (as one queued twice did before).
		await host.records.deleteReceipt("shop", "pr-5");
		await host.records.deletePreview("shop", "pr-5");
		runner.finish(buildOf(removal), {
			status: "failed",
			error: 'Stage "pr-5" has no receipt; nothing to destroy.',
		});
		await sync();
		const raw = JSON.parse(
			(await host.secrets.get("telos-console", "deploys", "RunsV3")) ?? "[]",
		) as Run[];
		/** Stored JSON: a later run in the stored shape, made from the first. */
		const later = Array.from(
			{ length: 120 },
			(_, index): Record<string, unknown> => ({
				...raw[0],
				id: `later-${index}`,
				request: {
					...raw[0]?.request,
					action: "deploy",
					target: { kind: "environment", name: "staging" },
					origin: "manual",
				},
				trigger: { kind: "manual" },
				status: "succeeded",
				phase: undefined,
				finishedAt: "2026-01-01T00:00:00.000Z",
				reported: true,
			}),
		);
		await host.secrets.set(
			"telos-console",
			"deploys",
			"RunsV3",
			JSON.stringify([...later, ...raw]),
		);
		await sync();
		const runs = await listRuns();
		expect(runs.some((run) => run.id === removal.id)).toBe(false);
		expect(runs.some((run) => run.id === first.id)).toBe(false);
	});
});
