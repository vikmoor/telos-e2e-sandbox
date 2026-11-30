import {
	consoleWorkProblem,
	insertProject,
	REQUIREMENTS_STAGE,
	readProjects,
} from "telos/platform";
import { putStoredReceipt } from "telos/platform/fixtures";
import { useTestApp } from "telos/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { FakeExecutor } from "~registry/ports/executor/executor.fake.ts";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import { FakeProbe } from "~registry/ports/probe/probe.fake.ts";
import {
	call,
	catalogOf,
	receiptOf,
	SESSION_KEY,
	seedInspection,
} from "~registry/testing/support.ts";
import { saveSettings } from "../config/settings.ts";
import { listRuns, submit } from "../deploys/runs.ts";
import { approve } from "../pulls/reviews.ts";
import { enqueueResourceJob } from "../resources/jobs.ts";

const host = memoryHost();
const executor = new FakeExecutor();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { Host: host, Executor: executor, Probe: new FakeProbe() },
});

const dev = { kind: "environment", name: "dev" } as const;
const config = { version: 5 as const, environments: {} };
/** A finished run of `tools` as stored: failed after its build started unless `extra` says otherwise. */
const run = (id: string, extra: Record<string, unknown> = {}) => ({
	id,
	request: {
		project: "tools",
		target: dev,
		action: "deploy",
		origin: "manual",
		source: { repository: "acme/tools", directory: ".", sha: "old" },
		config: {
			version: 5,
			environments: { dev: { provider: { aws: { region: "us-east-1" } } } },
		},
		settingsRevision: "rev",
	},
	trigger: { kind: "manual" },
	createdAt: "2026-11-17T04:00:00.000Z",
	status: "failed",
	startedAt: "2026-11-17T04:00:00.000Z",
	finishedAt: "2026-11-17T04:10:00.000Z",
	buildId: `build-${id}`,
	error: "tests failed",
	reported: true,
	...extra,
});

/**
 * What the first incarnation of `tools` left, owning nothing: finished
 * runs (a deploy, a failure, and the removal that settled both), archived
 * history (an earlier failure after its build, settled by that removal),
 * a preview approval, a rollback record, and a requirements reading.
 */
async function seedIncarnation() {
	await host.secrets.set(
		"telos-console",
		"deploys",
		"RunsV3",
		JSON.stringify([
			run("removed", {
				request: { ...run("x").request, action: "destroy" },
				status: "succeeded",
				createdAt: "2026-11-17T06:00:00.000Z",
			}),
			run("failed", { createdAt: "2026-11-17T05:00:00.000Z" }),
			run("deployed", {
				status: "succeeded",
				createdAt: "2026-11-17T04:00:00.000Z",
			}),
		]),
	);
	await host.secrets.set(
		"telos-console",
		"history",
		"tools",
		JSON.stringify([
			{
				kind: "run",
				id: "archived",
				project: "tools",
				target: dev,
				action: "deploy",
				origin: "manual",
				status: "failed",
				buildId: "build-archived",
				repository: "acme/tools",
				directory: ".",
				sha: "older",
				settingsRevision: "rev",
				trigger: { kind: "manual" },
				createdAt: "2026-11-16T00:00:00.000Z",
			},
		]),
	);
	await host.secrets.set("telos-console", "approvals", "tools:5", "{}");
	await host.secrets.set("telos-console", "approvals", "toolshed:5", "{}");
	await host.secrets.set("telos-console", "rollbacks", "tools:dev", "{}");
	await seedInspection(
		host,
		{ project: "tools", repository: "acme/tools", directory: ".", sha: "old" },
		catalogOf({ application: "tools" }),
	);
}

/** That nothing of the first incarnation is left under the name. */
async function nothingInherited() {
	expect(
		(await listRuns()).filter((entry) => entry.request.project === "tools"),
	).toEqual([]);
	expect(await host.secrets.get("telos-console", "history", "tools")).toBe(
		undefined,
	);
	expect(await host.secrets.list("telos-console", "approvals")).toEqual([
		"toolshed:5",
	]);
	expect(await host.secrets.list("telos-console", "rollbacks")).toEqual([]);
	expect(await host.secrets.list("tools", REQUIREMENTS_STAGE)).toEqual([]);
	expect(await host.secrets.list("telos-console", "inspections")).toEqual([]);
	expect(await host.records.listFootprints("tools")).toEqual([]);
	// No deploy of the first, in the store or archived, is listed (and so none is a rollback choice).
	const deploys = await call<{ deploys: unknown[] }>(
		app,
		"GET",
		"/projects/tools/deploys",
	);
	expect(deploys.body.deploys).toEqual([]);
}

const lifecycle = async () =>
	(await readProjects(host)).find((record) => record.name === "tools")
		?.lifecycle;

/** Make one step of the clean-up fail, as a crash there would cut it short. Returns how to undo it. */
function interrupt(step: string): () => void {
	const secrets = host.secrets;
	const records = host.records;
	const { unset, compareAndSet } = secrets;
	const { listFootprints } = records;
	const failing = (stage: string) => {
		secrets.unset = async (project, at, name) => {
			if (at === stage) throw new Error(`crashed removing ${stage}`);
			return unset.call(secrets, project, at, name);
		};
	};
	switch (step) {
		case "approvals":
		case "rollbacks":
		case "inspections":
		case "history":
			failing(step);
			break;
		case "requirements":
			failing(REQUIREMENTS_STAGE);
			break;
		case "runs":
			secrets.compareAndSet = async (project, stage, name, expected, next) => {
				if (name === "RunsV3") throw new Error("crashed removing runs");
				return compareAndSet.call(
					secrets,
					project,
					stage,
					name,
					expected,
					next,
				);
			};
			break;
		case "footprints":
			// The last step: reached once the history is gone.
			records.listFootprints = async (project) => {
				if (
					project === "tools" &&
					(await secrets.get("telos-console", "history", "tools")) === undefined
				)
					throw new Error("crashed removing footprints");
				return listFootprints.call(records, project);
			};
			break;
	}
	return () => {
		secrets.unset = unset;
		secrets.compareAndSet = compareAndSet;
		records.listFootprints = listFootprints;
	};
}

beforeEach(async () => {
	Object.assign(host, memoryHost());
	executor.starts = [];
	executor.states.clear();
	await insertProject(host, {
		name: "tools",
		createdAt: "2026-11-17T00:00:00.000Z",
	});
	await host.records.putConfig("tools", config);
	await seedIncarnation();
});

describe("forgetting a project", () => {
	const steps = [
		"approvals",
		"rollbacks",
		"inspections",
		"requirements",
		"runs",
		"history",
		"footprints",
	];
	for (const step of steps)
		for (const resume of ["delete", "worker"] as const)
			it(`keeps the name reserved when cut short at ${step}, admits no work, and finishes when resumed by ${resume === "delete" ? "removing it again" : "the worker"}`, async () => {
				const undo = interrupt(step);
				expect((await call(app, "DELETE", "/projects/tools")).status).toBe(500);
				undo();
				expect(await lifecycle()).toMatchObject({ state: "forgetting" });
				// A read meanwhile (which stores any footprint it derives) changes nothing of that.
				await call(app, "GET", "/projects/tools/environments");

				// Listed as being removed, not as a project recovered from what it owns.
				const listed = await call<{
					projects: { name: string; recovered: boolean; lifecycle?: unknown }[];
				}>(app, "GET", "/projects");
				expect(
					listed.body.projects.filter((project) => project.name === "tools"),
				).toEqual([
					expect.objectContaining({
						recovered: false,
						lifecycle: expect.objectContaining({ state: "forgetting" }),
					}),
				]);

				// The name is reserved, and no new work is admitted.
				const again = await call<{ error: { message: string } }>(
					app,
					"POST",
					"/projects",
					{ name: "tools" },
				);
				expect(again.status).toBe(409);
				expect(again.body.error.message).toMatch(/being removed/u);
				await expect(submit(run("new").request as never)).rejects.toThrow(
					/being removed/u,
				);
				await expect(
					enqueueResourceJob({
						project: "tools",
						owner: dev,
						kind: "database",
						name: "A",
						action: "create",
					} as never),
				).rejects.toThrow(/being removed/u);
				await expect(saveSettings("tools", config, "whatever")).rejects.toThrow(
					/being removed/u,
				);
				await expect(
					approve("tools", 5, "deployed", "old", "rev", "me"),
				).rejects.toThrow(/being removed/u);
				expect(
					await consoleWorkProblem(host, "tools", {
						kind: "database",
						name: "A",
						owner: dev,
					}),
				).toMatch(/removing tools/u);
				expect(await lifecycle()).toMatchObject({ state: "forgetting" });

				if (resume === "delete")
					expect((await call(app, "DELETE", "/projects/tools")).status).toBe(
						204,
					);
				else await call(app, "POST", "/workspace/sync", {});
				// Released only now, every step done.
				expect(await lifecycle()).toBeUndefined();

				// Made again under the name: it inherits nothing of the first.
				expect(
					(await call(app, "POST", "/projects", { name: "tools" })).status,
				).toBe(200);
				expect(await lifecycle()).toEqual({ state: "active" });
				await nothingInherited();
				// Its settings were kept: what someone configured, not evidence of what ran.
				expect(await host.records.getConfig("tools")).toMatchObject(config);
			});

	it("puts a project being forgotten back as active when it turns out to own something", async () => {
		const undo = interrupt("runs");
		expect((await call(app, "DELETE", "/projects/tools")).status).toBe(500);
		undo();
		// Something outside the console's admission (the CLI, say) deployed it meanwhile.
		await putStoredReceipt(
			host.records,
			"tools",
			receiptOf({ application: "tools", stage: "dev" }),
		);
		const sync = await call<{ problems: string[] }>(
			app,
			"POST",
			"/workspace/sync",
			{},
		);
		expect(sync.body.problems.join("\n")).toMatch(/tools: kept/u);
		expect(await lifecycle()).toEqual({ state: "active" });
		expect((await call(app, "DELETE", "/projects/tools")).status).toBe(409);
	});

	it("checks what a project owns before it is marked, and leaves it active when it owns something", async () => {
		await host.records.putConfig("tools", {
			version: 5,
			environments: { dev: { provider: { aws: { region: "us-east-1" } } } },
		});
		expect((await call(app, "DELETE", "/projects/tools")).status).toBe(409);
		expect(await lifecycle()).toEqual({ state: "active" });
	});

	it("forgets a project at once when nothing cuts it short, and keeps an entry stored before lifecycles as active", async () => {
		const raw = await host.secrets.get("telos-console", "apps", "Applications");
		// Active entries are stored as they were before lifecycles: with none.
		expect(JSON.parse(raw ?? "[]")).toEqual([
			{ name: "tools", createdAt: "2026-11-17T00:00:00.000Z" },
		]);
		expect((await call(app, "DELETE", "/projects/tools")).status).toBe(204);
		expect(await lifecycle()).toBeUndefined();
		await insertProject(host, {
			name: "tools",
			createdAt: "2026-11-18T00:00:00.000Z",
		});
		await nothingInherited();
	});
});
