import { createHash } from "node:crypto";
import {
	CONSOLE_RECORDS_PROJECT,
	CONSOLE_STORES,
	type ConfigDocument,
	REQUIREMENTS_STAGE,
} from "telos/platform";
import { useTestApp } from "telos/testing";
import { beforeEach, describe, expect, it } from "vitest";
import {
	type Asked,
	begin,
	failed,
	failedBeforeBuild,
	forceFailed,
	searched,
	startFailed,
} from "~registry/domain/execution.ts";
import { refusalOf } from "~registry/ports/executor/executor.codebuild.ts";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import { SESSION_KEY } from "~registry/testing/support.ts";
import {
	changedEnvironments,
	deploymentSettingsRevision,
	documentRevision,
} from "../config/settings.ts";
import { readApproval } from "../pulls/reviews.ts";
import { automaticTrigger } from "../pulls/workflow.ts";
import { listResourceJobs } from "../resources/jobs.ts";
import { inspectionCatalog } from "../resources/requirements.ts";
import { readHistory, upgradeDeploy } from "./history.ts";
import { same, settingsDiffer } from "./rollback.ts";
import {
	type DeployRequest,
	destroyRequest,
	listRuns,
	presentRun,
	type Run,
	rollbackRequest,
} from "./runs.ts";
import { deliveryKey, type Trigger } from "./triggers.ts";

const host = memoryHost();
useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { Host: host },
});
beforeEach(() => {
	Object.assign(host, memoryHost());
});

const AT = "2026-01-01T00:00:00.000Z";
const config: ConfigDocument = {
	version: 5,
	environments: {
		production: {
			branch: "main",
			deploy: "on-push",
			provider: { aws: { region: "us-east-1" } },
			previews: { ttl: "7d" },
		},
		staging: {
			branch: "develop",
			deploy: "manual",
			provider: { aws: { region: "us-east-2" } },
		},
	},
	updatedAt: AT,
};
const production = { kind: "environment", name: "production" } as const;
const preview = {
	kind: "preview",
	name: "pr-5",
	environment: "production",
} as const;
/** The source every run here was made from. */
const shop = { repository: "acme/shop", directory: "." } as const;

/** A push's deploy of production at `sha`, frozen with `settings`. */
const branchDeploy = (
	sha = "commit-one",
	settings: ConfigDocument = config,
): DeployRequest => ({
	project: "shop",
	config: settings,
	settingsRevision: deploymentSettingsRevision(settings, production),
	action: "deploy",
	origin: "branch",
	target: production,
	source: { ...shop, sha, branch: "main" },
});

/** Pull request 5's deploy of its preview at `sha`. */
const pullDeploy = (sha = "commit-one"): DeployRequest => ({
	project: "shop",
	config,
	settingsRevision: deploymentSettingsRevision(config, preview),
	action: "deploy",
	origin: "pr",
	target: preview,
	source: { ...shop, sha, branch: "feature", number: 5 },
});

/** A run of `request` that succeeded, made for `trigger`. */
const succeededRun = (
	request: DeployRequest,
	trigger: Trigger = { kind: "manual" },
	id = "run-1",
): Run => ({
	id,
	createdAt: AT,
	request,
	trigger,
	status: "succeeded",
	finishedAt: AT,
});

describe("deployment-settings revision", () => {
	it("changes only with the target's own settings, never with another environment's or a re-save", () => {
		const revision = deploymentSettingsRevision(config, production);
		// Saving another environment.
		expect(
			deploymentSettingsRevision(
				{
					...config,
					environments: {
						...config.environments,
						staging: {
							...config.environments.staging,
							provider: { aws: { region: "eu-west-1" } },
						},
					},
				},
				production,
			),
		).toBe(revision);
		// Saving the same settings again: a new time, keys in another order.
		const own = config.environments.production;
		const other = config.environments.staging;
		if (!own || !other) throw new Error("fixture");
		const { branch: _branch, ...rest } = own;
		expect(
			deploymentSettingsRevision(
				{
					version: 5,
					updatedAt: "2026-02-02T00:00:00.000Z",
					environments: {
						staging: other,
						production: { ...rest, branch: "main" },
					},
				},
				production,
			),
		).toBe(revision);
		// A provider's options in another order.
		expect(
			deploymentSettingsRevision(
				{
					...config,
					environments: {
						...config.environments,
						production: {
							...own,
							provider: { aws: { region: "us-east-1" } },
							services: {
								runtimes: {
									api: { aws: { memoryMb: 512, region: "us-east-2" } },
								},
							},
						},
					},
				},
				production,
			),
		).toBe(
			deploymentSettingsRevision(
				{
					...config,
					environments: {
						...config.environments,
						production: {
							...own,
							services: {
								runtimes: {
									api: { aws: { region: "us-east-2", memoryMb: 512 } },
								},
							},
						},
					},
				},
				production,
			),
		);
		// Recorded revisions stay valid: the canonical form is the one deploys have always recorded.
		expect(revision).toBe(
			createHash("sha256")
				.update(
					'{"branch":"main","deploy":"on-push","previews":{"ttl":"7d"},"provider":{"aws":{"region":"us-east-1"}}}',
				)
				.digest("hex"),
		);
		// Changing its own settings.
		expect(
			deploymentSettingsRevision(
				{
					...config,
					environments: {
						...config.environments,
						production: {
							...config.environments.production,
							provider: { aws: { region: "us-west-2" } },
						} as never,
					},
				},
				production,
			),
		).not.toBe(revision);
		// A preview deploys with its base's settings.
		expect(deploymentSettingsRevision(config, preview)).toBe(revision);
		// The document revision, for concurrency, still sees every change.
		expect(documentRevision({ ...config, updatedAt: "later" })).not.toBe(
			documentRevision(config),
		);
	});

	it("names the environments a save changes", () => {
		const next = {
			...config,
			updatedAt: "later",
			environments: {
				...config.environments,
				staging: {
					...config.environments.staging,
					deploy: "on-push",
				} as never,
			},
		};
		expect([...changedEnvironments(config, next)]).toEqual(["staging"]);
		expect([...changedEnvironments(config, { ...config })]).toEqual([]);
		// A document that cannot be read today counts every environment as changed.
		expect(
			[
				...changedEnvironments(
					{
						version: 2,
						environments: { production: { databases: { neon: {} } } },
					} as never,
					config,
				),
			].sort(),
		).toEqual(["production", "staging"]);
	});

	it("is what rollback's same and settingsDiffer both compare", () => {
		const run = succeededRun(branchDeploy());
		const resaved = {
			...config,
			updatedAt: "later",
			environments: {
				...config.environments,
				staging: { ...config.environments.staging, deploy: "on-push" },
			},
		} as ConfigDocument;
		expect(settingsDiffer(run, resaved)).toBe(false);
		const other = succeededRun(
			branchDeploy("commit-one", resaved),
			{ kind: "manual" },
			"run-2",
		);
		expect(same(run, other)).toBe(true);
		// The same commit and settings from another directory or repository is another choice.
		for (const source of [
			{ directory: "examples/other" },
			{ repository: "fork/shop" },
		]) {
			const elsewhere = {
				...other,
				request: {
					...other.request,
					source: { ...other.request.source, ...source },
				},
			} as Run;
			expect(same(run, elsewhere)).toBe(false);
		}
		const moved = {
			...config,
			environments: {
				...config.environments,
				production: {
					...config.environments.production,
					provider: { aws: { region: "us-west-2" } },
				},
			},
		} as ConfigDocument;
		expect(settingsDiffer(run, moved)).toBe(true);
	});
});

describe("ending work that asked for a build", () => {
	const asked: Asked = {
		status: "running",
		startedAt: AT,
		startRequestedAt: AT,
	};

	it("keeps it recovering whatever the error, until evidence says no build exists", () => {
		expect(startFailed(asked, "socket hang up", AT)).toMatchObject({
			status: "running",
			recovering: "socket hang up",
		});
		expect(startFailed(asked, "AccessDenied", AT, "refused")).toEqual({
			status: "failed",
			startedAt: AT,
			finishedAt: AT,
			error: "AccessDenied",
		});
		expect(startFailed(begin(AT), "no token", AT)).toMatchObject({
			status: "failed",
		});
	});

	it("never forgets the request when failed any other way: it may have built", () => {
		const ended = failed(asked, "gone", AT);
		expect(ended).toMatchObject({ startRequestedAt: AT });
		expect(failedBeforeBuild({ ...ended, phase: "preparing" })).toBe(false);
		expect(forceFailed(asked, "forced", AT)).toMatchObject({
			startRequestedAt: AT,
			forced: true,
		});
	});

	it("reads a search: found is accepted, absent clears the request, unknown keeps recovering", () => {
		expect(
			searched(asked, { status: "found", build: { buildId: "b1" } }),
		).toEqual({ status: "running", startedAt: AT, buildId: "b1" });
		expect(searched(asked, { status: "absent" })).toEqual(begin(AT));
		expect(
			searched(asked, { status: "unknown", reason: "throttled" }, "Ask."),
		).toMatchObject({
			startRequestedAt: AT,
			recovering: expect.stringMatching(/throttled.*Ask\.$/u),
		});
	});

	it("reads only an answer that proves the start request started nothing as CodeBuild refusing it", () => {
		const answer = (
			status: number,
			extra: { attempts?: number; name?: string } = {},
		) =>
			Object.assign(new Error(extra.name ?? "denied"), {
				...(extra.name ? { name: extra.name } : {}),
				$metadata: {
					httpStatusCode: status,
					...(extra.attempts ? { attempts: extra.attempts } : {}),
				},
			});
		expect(refusalOf(new Error("reset"), true)).toBeUndefined();
		expect(refusalOf(answer(503), true)).toBeUndefined();
		expect(refusalOf(answer(403), true)).toEqual({
			status: "refused",
			httpStatus: 403,
			reason: "denied",
		});
		// After a retry, an earlier attempt may have been accepted with its answer lost.
		expect(refusalOf(answer(400, { attempts: 3 }), true)).toBeUndefined();
		// Before StartBuild is sent, nothing was asked for.
		expect(refusalOf(answer(400, { attempts: 3 }), false)).toMatchObject({
			status: "refused",
		});
		// A token mismatch says an earlier request with the job's token was accepted.
		expect(
			refusalOf(
				Object.assign(answer(400, { name: "InvalidInputException" }), {
					message: "Idempotency token mismatch",
				}),
				true,
			),
		).toBeUndefined();
	});
});

describe("automatic deploys", () => {
	const revision = deploymentSettingsRevision(config, production);
	const push = {
		kind: "push",
		environment: "production",
		sha: "sha",
		revision,
		source: shop,
	} as const;
	const pull = {
		kind: "pull",
		number: 5,
		sha: "sha",
		revision,
		source: shop,
	} as const;
	/** A run made for `trigger`, frozen with settings of revision `settingsRevision`. */
	const run = (trigger: Trigger, settingsRevision: string, id = "a1"): Run => {
		const request =
			trigger.kind === "pull" ? pullDeploy("sha") : branchDeploy("sha");
		return succeededRun({ ...request, settingsRevision }, trigger, id);
	};

	it("deploys again when settings changed and changed back", () => {
		const other = "f".repeat(64);
		const first = run(push, revision, "a1");
		const changed = run({ ...push, revision: other }, other, "a2");
		const again = automaticTrigger([changed, first], "shop", push);
		expect(again).toEqual({ ...push, after: "a2" });
		expect(again && deliveryKey(again)).toBe(
			`branch:production:sha:${revision}:in:acme/shop:.:after:a2`,
		);
		expect(
			automaticTrigger([changed, first], "shop", { ...push, revision: other }),
		).toBeUndefined();
	});

	it("knows a failed automatic run compacted into history as requested, by the trigger archived with it", () => {
		const failedRun = {
			...run(push, revision, "a1"),
			status: "failed",
			finishedAt: AT,
			error: "Could not read requirements",
			phase: "requirements",
		} as Run;
		const archived = presentRun(failedRun);
		expect(archived.trigger).toMatchObject({ kind: "push", sha: "sha" });
		// Gone from the run store: without its history it would be queued again.
		expect(automaticTrigger([], "shop", push)).toEqual(push);
		expect(automaticTrigger([], "shop", push, [archived])).toBeUndefined();
		expect(
			automaticTrigger([], "shop", { ...push, revision: "f".repeat(64) }, [
				archived,
			]),
		).toBeDefined();
	});

	it("keeps a reopened pull request's deploys apart from the first ones", () => {
		const first = run(pull, revision);
		const reopened = automaticTrigger([first], "shop", {
			...pull,
			reopened: "c1",
		});
		expect(reopened && deliveryKey(reopened)).toBe(
			`pr:5:sha:${revision}:in:acme/shop:.:reopened:c1`,
		);
	});

	it("deploys again when the project is pointed at another repository or directory at the same commit and settings", () => {
		const old = run(push, revision);
		for (const source of [
			{ repository: "fork/shop", directory: "." },
			{ repository: "acme/shop", directory: "examples/shop" },
		]) {
			const moved = automaticTrigger([old], "shop", { ...push, source });
			expect(moved).toEqual({ ...push, source });
			expect(moved && deliveryKey(moved)).not.toBe(deliveryKey(old.trigger));
		}
		// Pull request 5 of another repository is another pull request.
		expect(
			automaticTrigger([run(pull, revision)], "shop", {
				...pull,
				source: { repository: "fork/shop", directory: "." },
			}),
		).toMatchObject({ kind: "pull", source: { repository: "fork/shop" } });
	});
	it("does not queue the same source's deploy twice, and deploys a source changed back", () => {
		const fork = { repository: "fork/shop", directory: "." } as const;
		const old = run(push, revision, "a1");
		const moved = {
			...old,
			id: "a2",
			trigger: { ...push, source: fork },
			request: {
				...old.request,
				source: { ...old.request.source, repository: "fork/shop" },
			},
		} as unknown as Run;
		// Asked again with the same source: already requested.
		expect(
			automaticTrigger([moved, old], "shop", { ...push, source: fork }),
		).toBeUndefined();
		// Pointed back: the newest deploy of this commit is the fork's, so it deploys again, under a key of its own.
		expect(automaticTrigger([moved, old], "shop", push)).toEqual({
			...push,
			after: "a2",
		});
	});
});

describe("requests", () => {
	it("builds a destroy without a rollback", () => {
		const rollback = rollbackRequest(branchDeploy(), production, "earlier");
		const destroy = destroyRequest(rollback);
		expect(destroy.action).toBe("destroy");
		expect(destroy.rollback).toBeUndefined();
		expect("rollback" in destroy).toBe(false);
	});
});

describe("records stored in an earlier shape", () => {
	it("are refused with what cannot be read, never upgraded", async () => {
		const runs = CONSOLE_STORES.runs;
		await host.secrets.set(
			CONSOLE_RECORDS_PROJECT,
			runs.stage,
			runs.name,
			JSON.stringify([
				{ ...succeededRun(branchDeploy()), trigger: undefined, delivery: "x" },
			]),
		);
		await expect(listRuns()).rejects.toThrow(
			"The stored deploy run run-1 is not in the shape this console stores (its trigger's shape). Records from an earlier console are not read: remove it.",
		);
		await host.secrets.set(
			"telos-console",
			"deploys",
			"ResourceJobs",
			JSON.stringify([
				{
					id: "j1",
					project: "shop",
					environment: "production",
					kind: "database",
					name: "Shop",
					action: "create",
					status: "failed",
					createdAt: AT,
				},
			]),
		);
		await expect(listResourceJobs()).rejects.toThrow(
			/the instance it works on/u,
		);
		// Work on an external database is only ever an environment's.
		await host.secrets.set(
			"telos-console",
			"deploys",
			"ResourceJobs",
			JSON.stringify([
				{
					id: "j2",
					project: "shop",
					owner: { kind: "preview", name: "pr-1", environment: "production" },
					kind: "database",
					name: "Shop",
					action: "forget",
					status: "queued",
					createdAt: AT,
				},
			]),
		);
		await expect(listResourceJobs()).rejects.toThrow(
			/an external database's work for a preview/u,
		);
		await host.secrets.set(
			CONSOLE_RECORDS_PROJECT,
			CONSOLE_STORES.approvals.stage,
			"shop:7",
			JSON.stringify({
				runId: "run-1",
				sha: "commit-one",
				configRevision: "r",
				identity: "someone",
				at: AT,
			}),
		);
		await expect(readApproval("shop", 7)).rejects.toThrow(
			"The approval of shop:7 is not in the shape this console stores (its settings revision).",
		);
	});
});

describe("a worker older than this console", () => {
	it("is refused: the repository's Telos is too old", async () => {
		const source = {
			project: "shop",
			repository: "acme/shop",
			directory: ".",
			sha: "commit-one",
		};
		const id = createHash("sha256")
			.update(JSON.stringify(source))
			.digest("hex");
		const inspections = CONSOLE_STORES.inspections.stage;
		await host.secrets.set(
			CONSOLE_RECORDS_PROJECT,
			inspections,
			id,
			JSON.stringify({
				id,
				attempt: "a",
				source,
				createdAt: AT,
				status: "succeeded",
				finishedAt: AT,
			}),
		);
		const catalog = { application: "shop", databases: [] };
		const record = (extra: object) =>
			host.secrets.set(
				"shop",
				REQUIREMENTS_STAGE,
				id,
				JSON.stringify({ sha: "commit-one", catalog, ...extra }),
			);
		await record({ capabilities: ["deployment-footprints"] });
		await expect(inspectionCatalog(source)).rejects.toThrow(
			"The Telos version that acme/shop pins at commit-one is too old for this console",
		);
		await record({ protocol: 1 });
		expect(await inspectionCatalog(source)).toEqual(catalog);
	});
});

describe("archived history stored in earlier shapes", () => {
	it("reads a flat environment and from as a target, and a bulk cleanup as none", async () => {
		const flat = {
			id: "d1",
			project: "shop",
			environment: "pr-5",
			from: "production",
			action: "deploy",
			origin: "pr",
			status: "succeeded",
			createdAt: AT,
			configRevision: "whole-document",
		} as const;
		expect(upgradeDeploy(flat)).toEqual({
			kind: "run",
			id: "d1",
			project: "shop",
			target: preview,
			action: "deploy",
			origin: "pr",
			status: "succeeded",
			createdAt: AT,
		});
		await host.secrets.set(
			"telos-console",
			"history",
			"shop",
			JSON.stringify([
				flat,
				{ ...flat, id: "d2", environment: "production", from: undefined },
				{
					id: "d3",
					project: "shop",
					environment: "",
					action: "reap",
					origin: "manual",
					status: "failed",
					createdAt: AT,
					error: "boom",
				},
				{
					id: "d4",
					project: "shop",
					target: production,
					action: "deploy",
					origin: "cli",
					status: "succeeded",
					createdAt: AT,
					finishedAt: AT,
				},
				{
					id: "d5",
					project: "shop",
					target: null,
					action: "reap",
					origin: "manual",
					status: "succeeded",
					createdAt: AT,
				},
			]),
		);
		const history = await readHistory("shop");
		expect(
			history.map((entry) => [
				entry.kind,
				entry.kind === "reap" ? null : entry.target,
			]),
		).toEqual([
			["run", preview],
			["run", production],
			["reap", null],
			["cli", production],
			["reap", null],
		]);
		expect(history[3]).not.toHaveProperty("origin");
		expect(history[2]).toMatchObject({ origin: "manual", error: "boom" });
	});
});
