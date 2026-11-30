import { describe, expect, it } from "vitest";
import type { ResourceJob } from "../resources/jobs.ts";
import type { Run } from "./runs.ts";
import { heldBy, jobWaitingFor, waitingFor } from "./waiting.ts";

/** Just what `waitingFor` reads of a run. */
const run = (
	id: string,
	status: Run["status"],
	target: string,
	project = "shop",
): Run =>
	({
		id,
		status,
		createdAt: id,
		request: { project, target: { kind: "environment", name: target } },
	}) as unknown as Run;

const job = (
	name: string,
	action: ResourceJob["action"],
	status: ResourceJob["status"],
	project = "shop",
): ResourceJob =>
	({
		id: name,
		project,
		kind: "database",
		name,
		action,
		status,
		owner: { kind: "environment", name: "production" },
	}) as unknown as ResourceJob;

describe("what a queued deploy waits for", () => {
	const mine = run("3", "queued", "production");

	it("says nothing of a deploy that is not queued", () => {
		expect(
			waitingFor(run("1", "running", "production"), [], []),
		).toBeUndefined();
	});

	it("names a deploy of the same project running, before anything else", () => {
		const runs = [
			mine,
			run("2", "running", "pr-5"),
			run("1", "running", "x", "other"),
		];
		expect(
			waitingFor(mine, runs, [job("Analytics", "create", "running")]),
		).toEqual({
			kind: "deploy",
			target: "pr-5",
			status: "running",
		});
	});

	it("names the resource work before a deploy queued ahead of it, which waits for that too", () => {
		const runs = [mine, run("2", "queued", "pr-5")];
		expect(
			waitingFor(mine, runs, [job("Analytics", "create", "running")]),
		).toMatchObject({
			kind: "resource",
			name: "Analytics",
		});
	});

	it("names the oldest deploy of the project queued before it", () => {
		const runs = [
			run("4", "queued", "dev"),
			mine,
			run("2", "queued", "staging"),
			run("1", "queued", "qa"),
			run("0", "succeeded", "qa"),
		];
		expect(waitingFor(mine, runs, [])).toEqual({
			kind: "deploy",
			target: "qa",
			status: "queued",
		});
	});

	it("names the project's resource work a deploy waits for: any running job, or a queued one that makes an instance", () => {
		const runs = [mine];
		expect(
			waitingFor(mine, runs, [job("Analytics", "create", "running")]),
		).toEqual({
			kind: "resource",
			name: "Analytics",
			action: "create",
			stage: "production",
		});
		expect(
			waitingFor(mine, runs, [job("Reports", "create", "queued")]),
		).toMatchObject({
			kind: "resource",
			name: "Reports",
		});
		// A queued delete waits for the deploy, not the other way round; another project's job is not this one's.
		expect(
			waitingFor(mine, runs, [
				job("Old", "destroy", "queued"),
				job("Analytics", "create", "running", "other"),
				job("Done", "create", "succeeded"),
			]),
		).toEqual({ kind: "worker" });
	});
});

describe("what a queued resource job waits for", () => {
	const work = (
		id: string,
		name: string,
		action: ResourceJob["action"],
		status: ResourceJob["status"],
		{ project = "shop", stage = "production" } = {},
	): ResourceJob =>
		({
			id,
			project,
			kind: "database",
			name,
			action,
			status,
			owner: { kind: "environment", name: stage },
		}) as unknown as ResourceJob;

	it("says nothing of a job that is not queued", () => {
		const running = work("1", "Temp", "create", "running");
		expect(jobWaitingFor(running, [running], [])).toBeUndefined();
	});

	it("names a deploy of the project running, before anything else", () => {
		const create = work("2", "Temp", "create", "running");
		const destroy = work("3", "Temp", "destroy", "queued");
		expect(
			jobWaitingFor(destroy, [destroy, create], [run("9", "running", "pr-5")]),
		).toEqual({ kind: "deploy", target: "pr-5", status: "running" });
		// Another project's deploy holds nothing here.
		expect(
			jobWaitingFor(destroy, [destroy], [run("9", "running", "x", "other")]),
		).toEqual({ kind: "worker" });
	});

	it("names another job on the same database: one running, or one queued before it", () => {
		const create = work("1", "Temp", "create", "running");
		const destroy = work("2", "Temp", "destroy", "queued");
		// Jobs are stored newest first.
		expect(jobWaitingFor(destroy, [destroy, create], [])).toEqual({
			kind: "resource",
			name: "Temp",
			action: "create",
			stage: "production",
		});
		const queuedCreate = work("1", "Temp", "create", "queued");
		expect(jobWaitingFor(destroy, [destroy, queuedCreate], [])).toMatchObject({
			kind: "resource",
			action: "create",
		});
		// The older one does not wait for the newer; one of the same name elsewhere is another database.
		expect(jobWaitingFor(queuedCreate, [destroy, queuedCreate], [])).toEqual({
			kind: "worker",
		});
		const elsewhere = work("3", "Temp", "create", "running", {
			stage: "staging",
		});
		expect(jobWaitingFor(destroy, [destroy, elsewhere], [])).toEqual({
			kind: "worker",
		});
	});

	it("names a queued deploy that starts first, unless the project's resource work holds it", () => {
		const destroy = work("2", "Old", "destroy", "queued");
		const deploys = [run("8", "queued", "staging"), run("7", "queued", "qa")];
		expect(jobWaitingFor(destroy, [destroy], deploys)).toEqual({
			kind: "deploy",
			target: "qa",
			status: "queued",
		});
		// A queued create holds the deploys of its project, so it does not wait for them.
		const create = work("3", "New", "create", "queued");
		expect(jobWaitingFor(create, [create, destroy], deploys)).toEqual({
			kind: "worker",
		});
		expect(jobWaitingFor(destroy, [create, destroy], deploys)).toEqual({
			kind: "worker",
		});
	});
});

describe("what a deploy asked for now would wait for", () => {
	it("lists every job holding the project's deploys, oldest first, once each, by the worker's rule", () => {
		const jobs = [
			job("Orders", "create", "queued"),
			job("Archive", "destroy", "queued"),
			job("Analytics", "create", "running"),
			job("Old", "create", "succeeded"),
			job("Theirs", "create", "running", "other"),
			job("Analytics", "replace", "queued"),
		];
		expect(heldBy("shop", jobs)).toEqual([
			{ name: "Analytics", action: "create", stage: "production" },
			{ name: "Orders", action: "create", stage: "production" },
		]);
		expect(heldBy("shop", [])).toEqual([]);
		// A delete queued behind a create: the deploy still waits for the create, which is not made to last.
		expect(
			heldBy("shop", [
				job("Temp", "destroy", "queued"),
				job("Temp", "create", "running"),
			]),
		).toEqual([
			{ name: "Temp", action: "create", stage: "production", removed: true },
		]);
		// The same rule as a queued deploy's: whatever it names first is among them.
		const queued = waitingFor(
			run("1", "queued", "production"),
			[run("1", "queued", "production")],
			jobs,
		);
		expect(queued).toMatchObject({ kind: "resource" });
		expect(heldBy("shop", jobs).map((h) => h.name)).toContain(
			queued?.kind === "resource" ? queued.name : "",
		);
	});
});
