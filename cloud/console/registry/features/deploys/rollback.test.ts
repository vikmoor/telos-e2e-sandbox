import type { ConfigDocument, StoredConfigDocument } from "telos/platform";
import { putStoredReceipt } from "telos/platform/fixtures";
import { useTestApp } from "telos/testing";
import { beforeEach, expect, it } from "vitest";
import { FakeExecutor } from "~registry/ports/executor/executor.fake.ts";
import { FakeGitHub } from "~registry/ports/github/github.fake.ts";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import {
	call,
	catalogOf,
	readyDatabase,
	receiptOf,
	SESSION_KEY,
	seedInspection,
} from "~registry/testing/support.ts";
import { documentRevision } from "../config/settings.ts";
import { connections, githubStore } from "../connections/store.ts";
import { saveProject } from "../projects/projects.ts";
import { archiveHistory, readHistory } from "./history.ts";
import { liveDeploy } from "./live.ts";
import { rollbackState } from "./rollback.ts";
import { listRuns, presentRun, type Run, refreshRuns, submit } from "./runs.ts";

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
const options = "/projects/shop/environments/production/rollback";
type Options = {
	live: { id: string; sha: string; settingsRevision: string } | null;
	candidates: {
		id: string;
		sha: string;
		settingsDiffer: boolean;
		migrations: { database: string; names: string[] }[] | null;
		blocked: string | null;
	}[];
	rolledBack: { to: string; sha: string } | null;
	pending: { to: string; sha: string } | null;
	paused: boolean;
};
const read = async () => (await call<Options>(app, "GET", options)).body;
const sync = () => call(app, "POST", "/workspace/sync", {});
const latest = async () => (await listRuns())[0] as Run;

/** What each commit declares: the second and third add a migration the first did not have. */
const migrationsAt: Record<string, string[]> = {
	one: ["0000_initial.sql"],
	two: ["0000_initial.sql", "0001_add_notes.sql"],
	three: ["0000_initial.sql", "0001_add_notes.sql"],
	again: ["0000_initial.sql"],
};

async function push(sha: string) {
	gh.heads["acme/shop:main"] = sha;
	await seedInspection(
		host,
		{
			project: "shop",
			repository: "acme/shop",
			directory: "examples/shop",
			sha,
		},
		catalogOf({
			fingerprint: `fp-${sha}`,
			databases: [
				{
					name: "Shop",
					module: "shop",
					migrations: migrationsAt[sha] ?? [],
					fingerprint: sha,
				},
			],
		}),
	);
}

/** Let the worker start the queued deploy, then finish it as its build would. */
async function finish(): Promise<Run> {
	await sync();
	const run = await latest();
	if (run.status !== "running" || !run.buildId)
		throw new Error(`Deploy did not start: ${presentRun(run).error}`);
	await putStoredReceipt(
		host.records,
		"shop",
		receiptOf({
			stage: "production",
			runId: run.id,
			commit: run.request.source.sha,
			documentRevision: documentRevision(run.request.config),
			catalogFingerprint: `fp-${run.request.source.sha}`,
			deployedAt: new Date(Date.now() + runner.starts.length).toISOString(),
		}),
	);
	runner.finish(run.buildId, { status: "succeeded" });
	await sync();
	return latest();
}

async function deploy(sha: string): Promise<Run> {
	await push(sha);
	expect(
		(await call(app, "POST", "/projects/shop/environments/production/deploy"))
			.status,
	).toBe(200);
	return finish();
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
});

it("offers earlier deploys that differ from the live one, with the migrations that would stay applied", async () => {
	expect(await read()).toMatchObject({ live: null, candidates: [] });
	const one = await deploy("one");
	expect(one.status).toBe("succeeded");
	// One deploy is live and there is nothing earlier to go back to.
	expect(await read()).toMatchObject({
		live: { id: one.id, sha: "one" },
		candidates: [],
	});
	const two = await deploy("two");
	// Deploying the same commit and settings again adds no new choice.
	const again = await deploy("two");
	const offered = await read();
	expect(offered.live).toMatchObject({ id: again.id, sha: "two" });
	expect(offered.candidates).toEqual([
		expect.objectContaining({
			id: one.id,
			sha: "one",
			settingsDiffer: false,
			migrations: [{ database: "Shop", names: ["0001_add_notes.sql"] }],
			blocked: null,
		}),
	]);
	expect(offered).toMatchObject({ rolledBack: null, paused: false });
	// The live deploy, and one with its commit and settings, are not rollbacks.
	for (const id of [again.id, two.id])
		expect(
			(await call(app, "POST", `/projects/shop/deploys/${id}/rollback`)).status,
		).toBe(409);
	expect(
		(await call(app, "POST", "/projects/shop/deploys/nope/rollback")).status,
	).toBe(404);
});

it("counts the migrations of every deploy since the earlier one, not only the live one's", async () => {
	// A and B declare the same migrations; C applies one more; rolling back to B keeps it applied.
	const a = await deploy("one");
	const b = await deploy("again");
	await deploy("two");
	await call(app, "POST", `/projects/shop/deploys/${b.id}/rollback`);
	expect(await finish()).toMatchObject({ status: "succeeded" });
	const offered = await read();
	expect(offered.live).toMatchObject({ sha: "again" });
	expect(offered.candidates.find((c) => c.id === a.id)?.migrations).toEqual([
		{ database: "Shop", names: ["0001_add_notes.sql"] },
	]);
});

it("says the migrations since cannot be determined when a deploy since has no record of them", async () => {
	const one = await deploy("one");
	// A successful deploy since, compacted away with no receipt archived.
	await archiveHistory([
		{
			kind: "run",
			id: "gone",
			project: "shop",
			origin: "manual",
			action: "deploy",
			target: { kind: "environment", name: "production" },
			status: "succeeded",
			createdAt: one.createdAt,
			finishedAt: one.createdAt,
		},
	]);
	await deploy("again");
	expect(
		(await read()).candidates.find((c) => c.id === one.id)?.migrations,
	).toBeNull();
});

it("rolls back with the earlier deploy's commit and settings, and holds deploys on push until resumed", async () => {
	const one = await deploy("one");
	await deploy("two");
	// The settings change after both deploys: the environment now deploys on push.
	const current = structuredClone(config) as ConfigDocument & {
		environments: { production: { deploy: string } };
	};
	current.environments.production.deploy = "on-push";
	await host.records.putConfig("shop", current);
	expect((await read()).candidates[0]).toMatchObject({ settingsDiffer: true });

	const rolled = await call<{
		deploy: { id: string; sha: string; rollbackOf: string; origin: string };
	}>(app, "POST", `/projects/shop/deploys/${one.id}/rollback`);
	expect(rolled.status).toBe(200);
	expect(rolled.body.deploy).toMatchObject({
		sha: "one",
		rollbackOf: one.id,
		origin: "manual",
	});
	// Requested is not rolled back: nothing changed yet, but deploys on push already wait for it.
	expect(await read()).toMatchObject({
		rolledBack: null,
		pending: { to: one.id, sha: "one" },
		paused: true,
	});

	const done = await finish();
	expect(done).toMatchObject({
		id: rolled.body.deploy.id,
		status: "succeeded",
	});
	// The build ran the earlier commit with the settings that deploy had, not today's.
	const started = runner.starts.at(-1);
	expect(started?.command).toContain("--sha one");
	expect(started?.snapshot?.config).toEqual(one.request.config);
	expect(started?.snapshot?.configRevision).toBe(
		documentRevision(one.request.config),
	);
	// The saved settings are untouched.
	expect(await host.records.getConfig("shop")).toEqual(current);
	// The rollback is live now, and the deploy it replaced is what can be gone back to.
	const after = await read();
	expect(after.live).toMatchObject({ id: done.id, sha: "one" });
	expect(after.candidates.map((candidate) => candidate.sha)).toEqual(["two"]);
	expect(after).toMatchObject({
		rolledBack: { to: one.id, sha: "one" },
		paused: true,
	});
	expect(
		(
			await call<{ deploys: { id: string; rollbackOf?: string }[] }>(
				app,
				"GET",
				"/projects/shop/deploys?environment=production",
			)
		).body.deploys[0],
	).toMatchObject({ id: done.id, rollbackOf: one.id });

	// A push does not deploy while the environment is rolled back.
	await push("three");
	const before = (await listRuns()).length;
	await sync();
	expect(await listRuns()).toHaveLength(before);

	// Resuming deploys nothing by itself; the next reconcile deploys the branch head again.
	expect(
		(await call(app, "POST", "/projects/shop/environments/production/resume"))
			.status,
	).toBe(200);
	expect(await read()).toMatchObject({ rolledBack: null, paused: false });
	await sync();
	expect(await latest()).toMatchObject({
		request: { origin: "branch", source: { sha: "three" } },
	});
});

it("deploys the branch head again once a rollback is resumed, when the head was already deployed before it", async () => {
	const onPush = structuredClone(config) as ConfigDocument & {
		environments: { production: { deploy: string } };
	};
	onPush.environments.production.deploy = "on-push";
	await host.records.putConfig("shop", onPush);
	// Both commits arrive as pushes, so the head ("two") already has its push's run.
	await push("one");
	await sync();
	const one = await finish();
	await push("two");
	await sync();
	const two = await finish();
	expect(two.request).toMatchObject({
		origin: "branch",
		source: { sha: "two" },
	});

	await call(app, "POST", `/projects/shop/deploys/${one.id}/rollback`);
	const rolled = await finish();
	expect((await read()).live).toMatchObject({ id: rolled.id, sha: "one" });
	// Rolled back: the head is not deployed again while it is.
	const paused = (await listRuns()).length;
	await sync();
	expect(await listRuns()).toHaveLength(paused);

	// Resumed: what is live is no longer the head, so the next pass requests the head again.
	await call(app, "POST", "/projects/shop/environments/production/resume");
	await sync();
	expect(await listRuns()).toHaveLength(paused + 1);
	const again = await finish();
	expect(again).toMatchObject({
		status: "succeeded",
		request: { origin: "branch", source: { sha: "two" } },
	});
	expect(again.id).not.toBe(two.id);
	expect((await read()).live).toMatchObject({ id: again.id, sha: "two" });
	// And only once: the head is live again.
	const settled = (await listRuns()).length;
	await sync();
	await sync();
	expect(await listRuns()).toHaveLength(settled);
});

it("ends a rollback when someone deploys by hand, and refuses deploys from before databases were resources", async () => {
	const one = await deploy("one");
	await deploy("two");
	await call(app, "POST", `/projects/shop/deploys/${one.id}/rollback`);
	await finish();
	expect((await read()).rolledBack).not.toBeNull();
	await deploy("two");
	expect((await read()).rolledBack).toBeNull();

	// A deploy whose settings predate resources would manage databases itself if it ran again.
	await push("old");
	await submit({
		...one.request,
		origin: "manual",
		source: { ...one.request.source, sha: "old" },
		config: {
			...one.request.config,
			version: 3,
		} as unknown as StoredConfigDocument,
		settingsRevision: "old-revision",
	});
	const old = await finish();
	expect(old.status).toBe("succeeded");
	await deploy("two");
	const candidate = (await read()).candidates.find((c) => c.sha === "old");
	expect(candidate?.blocked).toMatch(/before databases became resources/u);
	const refused = await call<{ error: { code: string } }>(
		app,
		"POST",
		`/projects/shop/deploys/${old.id}/rollback`,
	);
	expect(refused.status).toBe(422);
	expect(refused.body.error.code).toBe("blocked");
});

it("is not rolled back when the rollback fails, and a push waits while one is queued", async () => {
	const one = await deploy("one");
	const two = await deploy("two");
	const current = structuredClone(config) as ConfigDocument & {
		environments: { production: { deploy: string } };
	};
	current.environments.production.deploy = "on-push";
	await host.records.putConfig("shop", current);
	await call(app, "POST", `/projects/shop/deploys/${one.id}/rollback`);
	const rollback = await latest();
	// A push while the rollback is queued does not race it.
	await push("three");
	await sync();
	const started = await latest();
	expect(started.id).toBe(rollback.id);
	expect(
		(await listRuns()).filter((run) => run.request.origin === "branch"),
	).toEqual([]);
	if (started.status !== "running" || !started.buildId)
		throw new Error("rollback did not start");
	runner.finish(started.buildId, { status: "failed", error: "boom" });
	await sync();
	expect(
		(await listRuns()).find((run) => run.id === rollback.id),
	).toMatchObject({
		status: "failed",
	});
	// The failed rollback changed nothing: what was live is live, and deploys on push carry on.
	const after = await read();
	expect(after).toMatchObject({
		live: { id: two.id, sha: "two" },
		rolledBack: null,
		pending: null,
		paused: false,
	});
	expect(await latest()).toMatchObject({
		request: { origin: "branch", source: { sha: "three" } },
	});
});

it("is not live once destroyed: nothing is offered, and a CLI deploy over a console one is live without a run", async () => {
	await deploy("one");
	await deploy("two");
	expect((await read()).candidates).toHaveLength(1);
	// The receipt is gone once the environment is removed.
	await host.records.deleteReceipt("shop", "production");
	expect(await read()).toMatchObject({ live: null, candidates: [] });
	// Someone deploys with the CLI: there is a receipt, but no run behind it.
	await putStoredReceipt(
		host.records,
		"shop",
		receiptOf({
			stage: "production",
			commit: "cli",
			deployedAt: new Date().toISOString(),
		}),
	);
	const runs = await listRuns();
	const receipt = await host.records.getReceipt("shop", "production");
	expect(
		liveDeploy(runs, receipt, { kind: "environment", name: "production" }),
	).toEqual({
		kind: "receipt",
		receipt,
	});
	expect(await read()).toMatchObject({ live: null, candidates: [] });
});

it("refuses a rollback record in any shape but the current one", async () => {
	const one = await deploy("one");
	await deploy("two");
	await call(app, "POST", `/projects/shop/deploys/${one.id}/rollback`);
	await finish();
	await host.secrets.set(
		"telos-console",
		"rollbacks",
		"shop:production",
		JSON.stringify({ to: one.id, sha: "one", at: "2026-01-01T00:00:00.000Z" }),
	);
	await expect(
		rollbackState("shop", { kind: "environment", name: "production" }),
	).rejects.toThrow(
		"The rollback record shop:production is not in the shape this console stores",
	);
});

it("treats a preview's name as that preview: nothing to roll back or resume, and no environment deploy or teardown of it", async () => {
	await host.records.putPreview("shop", {
		name: "pr-5",
		environment: "production",
		origin: "pr",
		number: 5,
		createdAt: "2026-11-17T00:00:00.000Z",
		expiresAt: "2026-12-17T00:00:00.000Z",
		resources: [],
	});
	const at = (path: string) => `/projects/shop/environments/pr-5/${path}`;
	expect((await call<Options>(app, "GET", at("rollback"))).body).toMatchObject({
		live: null,
		candidates: [],
		rolledBack: null,
		pending: null,
		paused: false,
	});
	for (const [path, words] of [
		["resume", /pr-5 is a preview of production/u],
		["deploy", /deploys from its pull request/u],
		["destroy", /removed when its pull request closes/u],
	] as const) {
		const refused = await call(app, "POST", at(path));
		expect(refused.status).toBe(422);
		expect(refused.body).toMatchObject({
			error: { code: "notEnvironment", message: expect.stringMatching(words) },
		});
	}
	expect(await listRuns()).toEqual([]);
});

/** Production, deployed on each push to main. */
async function onPush() {
	const current = structuredClone(config) as ConfigDocument & {
		environments: { production: { deploy: string } };
	};
	current.environments.production.deploy = "on-push";
	await host.records.putConfig("shop", current);
}
type Listed = { id: string; retryable: boolean; retryRefusal?: string };
const listed = async () =>
	(
		await call<{ deploys: Listed[] }>(
			app,
			"GET",
			"/projects/shop/deploys?environment=production",
		)
	).body.deploys;

it("retries only the latest attempt: an earlier deploy is made live again by rolling back to it, which is marked", async () => {
	await onPush();
	await push("one");
	const one = await finish();
	await push("two");
	const two = await finish();
	expect([one, two].map((run) => run.trigger.kind)).toEqual(["push", "push"]);
	expect(two.status).toBe("succeeded");

	const retried = await call<{ error: { message: string } }>(
		app,
		"POST",
		`/projects/shop/deploys/${one.id}/retry`,
	);
	expect(retried.status).toBe(409);
	expect(retried.body.error.message).toMatch(
		/A newer attempt for production is on record.*roll back to it/u,
	);
	// Nothing was queued, and the list offers Retry only where the route accepts it.
	expect((await latest()).id).toBe(two.id);
	expect(await listed()).toEqual([
		expect.objectContaining({ id: two.id, retryable: true }),
		expect.objectContaining({
			id: one.id,
			retryable: false,
			retryRefusal: retried.body.error.message,
		}),
	]);

	const rolled = await call<{ deploy: { id: string; rollbackOf: string } }>(
		app,
		"POST",
		`/projects/shop/deploys/${one.id}/rollback`,
	);
	expect(rolled.status).toBe(200);
	expect(rolled.body.deploy.rollbackOf).toBe(one.id);
	await finish();
	expect(await read()).toMatchObject({
		rolledBack: { to: one.id, sha: "one" },
		paused: true,
	});
	// The worker leaves it where it was put.
	await sync();
	expect((await latest()).id).toBe(rolled.body.deploy.id);
});

it("retries the newest run when it failed", async () => {
	await onPush();
	await push("one");
	const one = await finish();
	await push("two");
	await sync();
	const two = await latest();
	if (two.status !== "running" || !two.buildId)
		throw new Error("The push's deploy did not start");
	runner.finish(two.buildId, { status: "failed", error: "boom" });
	await sync();
	expect(await latest()).toMatchObject({ id: two.id, status: "failed" });
	expect(await listed()).toEqual([
		expect.objectContaining({ id: two.id, retryable: true }),
		expect.objectContaining({ id: one.id, retryable: false }),
	]);
	const retried = await call<{ deploy: { id: string; sha: string } }>(
		app,
		"POST",
		`/projects/shop/deploys/${two.id}/retry`,
	);
	expect(retried.status).toBe(200);
	expect(retried.body.deploy.sha).toBe("two");
	// The retry is now the latest attempt; the failed one is not retried again beside it.
	expect(
		(await call(app, "POST", `/projects/shop/deploys/${two.id}/retry`)).status,
	).toBe(409);
});

it("compacts the run store once a pass, keeping the run a rollback needs and archiving what it drops", async () => {
	const one = await deploy("one");
	await deploy("two");
	const raw = JSON.parse(
		(await host.secrets.get("telos-console", "deploys", "RunsV3")) ?? "[]",
	) as Record<string, unknown>[];
	const stored = raw.find((run) => run.id === one.id);
	/** Stored JSON: 120 later finished deploys of another environment. */
	const later = Array.from({ length: 120 }, (_, index) => ({
		...stored,
		id: `later-${index}`,
		request: {
			...(stored?.request as object),
			target: { kind: "environment", name: "staging" },
		},
	}));
	await host.secrets.set(
		"telos-console",
		"deploys",
		"RunsV3",
		JSON.stringify([...later, ...raw]),
	);
	// Writing a run between passes writes it alone: nothing is dropped.
	await submit(one.request);
	await refreshRuns();
	expect(await listRuns()).toHaveLength(123);
	await sync();
	const runs = await listRuns();
	// The newest 100, and production's deploys a rollback runs again.
	expect(runs.length).toBeLessThan(123);
	expect(runs.some((run) => run.id === one.id)).toBe(true);
	expect((await read()).candidates.map((c) => c.id)).toContain(one.id);
	const dropped = later
		.map((run) => run.id)
		.filter((id) => !runs.some((run) => run.id === id));
	expect(dropped.length).toBeGreaterThan(0);
	const archived = new Set((await readHistory("shop")).map((run) => run.id));
	expect(dropped.every((id) => archived.has(id))).toBe(true);
});

/** The rollbacks someone ended by deploying by hand or resuming (`resumeRollbacks`). */
const resumed = async (): Promise<string[]> =>
	(
		JSON.parse(
			(await host.secrets.get(
				"telos-console",
				"rollbacks",
				"shop:production",
			)) ?? '{"resumed":[]}',
		) as { resumed: string[] }
	).resumed;

it("deploys again after a queued rollback when Deploy is pressed twice, and ends the rollback", async () => {
	const one = await deploy("one");
	await deploy("two");
	// A deploy of the head queued by hand, then a rollback queued behind it.
	await push("three");
	const deployPath = "/projects/shop/environments/production/deploy";
	const first = await call<{ deploy: { id: string } }>(app, "POST", deployPath);
	expect(first.status).toBe(200);
	const rolled = await call<{ deploy: { id: string } }>(
		app,
		"POST",
		`/projects/shop/deploys/${one.id}/rollback`,
	);
	expect(rolled.status).toBe(200);
	expect(await resumed()).not.toContain(rolled.body.deploy.id);
	// Deploy pressed again: the first deploy would run before the rollback, so it is not this one.
	const again = await call<{ deploy: { id: string; rollbackOf?: string } }>(
		app,
		"POST",
		deployPath,
	);
	expect(again.status).toBe(200);
	expect(again.body.deploy.id).not.toBe(first.body.deploy.id);
	expect(again.body.deploy.id).not.toBe(rolled.body.deploy.id);
	expect(again.body.deploy.rollbackOf).toBeUndefined();
	// Deploying by hand ended the rollback.
	expect(await resumed()).toContain(rolled.body.deploy.id);
	// Pressed a third time, the newest queued deploy is the one returned.
	const third = await call<{ deploy: { id: string } }>(app, "POST", deployPath);
	expect(third.body.deploy.id).toBe(again.body.deploy.id);
});

it("never answers a Deploy with a queued rollback of the same commit, and ends that rollback", async () => {
	const one = await deploy("one");
	await deploy("two");
	const rolled = await call<{ deploy: { id: string } }>(
		app,
		"POST",
		`/projects/shop/deploys/${one.id}/rollback`,
	);
	expect(rolled.status).toBe(200);
	// The branch head is the rollback's commit, with the same settings: still a deploy of its own.
	await push("one");
	const pressed = await call<{ deploy: { id: string; rollbackOf?: string } }>(
		app,
		"POST",
		"/projects/shop/environments/production/deploy",
	);
	expect(pressed.status).toBe(200);
	expect(pressed.body.deploy.id).not.toBe(rolled.body.deploy.id);
	expect(pressed.body.deploy.rollbackOf).toBeUndefined();
	expect(await resumed()).toContain(rolled.body.deploy.id);
});

it("returns the queued deploy when Deploy is pressed again, and ends a rollback that went live before it", async () => {
	const one = await deploy("one");
	await deploy("two");
	await call(app, "POST", `/projects/shop/deploys/${one.id}/rollback`);
	const rollback = await finish();
	expect(await read()).toMatchObject({ rolledBack: { to: one.id } });
	// A deploy of the head queued without ending the rollback (not by the Deploy button).
	await push("three");
	const queued = await submit({
		...one.request,
		source: { ...one.request.source, sha: "three" },
	} as typeof one.request);
	const pressed = await call<{ deploy: { id: string } }>(
		app,
		"POST",
		"/projects/shop/environments/production/deploy",
	);
	expect(pressed.body.deploy.id).toBe(queued.id);
	expect(await resumed()).toContain(rollback.id);
	expect(await read()).toMatchObject({ rolledBack: null });
});
