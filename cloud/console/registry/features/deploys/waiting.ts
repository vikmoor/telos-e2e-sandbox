import { targetStage } from "telos/platform";
import {
	holdsDeploys,
	type ResourceAction,
	type ResourceJob,
} from "../resources/jobs.ts";
import type { Run } from "./runs.ts";

/**
 * Why a queued deploy has not started, from what the worker claims by
 * (`refreshRuns`): deploys of one project run one at a time, oldest first,
 * and wait for the project's resource work (any job running, or a queued
 * one that makes an instance, `projectsWithActiveResourceJobs`). Said as
 * what must end first: a deploy running, then the resource work (which
 * holds a deploy queued before it too), then a deploy queued before it.
 * When nothing holds it, it waits for the worker's next pass.
 */
export type WaitingFor =
	| {
			/** Another deploy of the project is running, or queued before it. */
			readonly kind: "deploy";
			/** That deploy's environment or preview. */
			readonly target: string;
			readonly status: "running" | "queued";
	  }
	| {
			/** Work on one of the project's resources. */
			readonly kind: "resource";
			readonly name: string;
			readonly action: ResourceAction;
			/** The environment or preview it is in. */
			readonly stage: string;
	  }
	| { readonly kind: "worker" };

/** What the queued `run` waits for; undefined for a run that is not queued. `runs` are stored newest first. */
export function waitingFor(
	run: Run,
	runs: readonly Run[],
	jobs: readonly ResourceJob[],
): WaitingFor | undefined {
	if (run.status !== "queued") return undefined;
	const { project } = run.request;
	const running = runs.find(
		(other) => other.status === "running" && other.request.project === project,
	);
	if (running)
		return {
			kind: "deploy",
			target: running.request.target.name,
			status: "running",
		};
	// Resource work holds every deploy of the project, those queued before it too: the first thing to end.
	const job = jobs.find((job) => job.project === project && holdsDeploys(job));
	if (job)
		return {
			kind: "resource",
			name: job.name,
			action: job.action,
			stage: targetStage(job.owner),
		};
	// Queued before it, the oldest first: further down the list, which is newest first.
	const at = runs.findIndex((other) => other.id === run.id);
	const ahead = [...runs.slice(at + 1)]
		.reverse()
		.find(
			(other) => other.status === "queued" && other.request.project === project,
		);
	if (ahead)
		return {
			kind: "deploy",
			target: ahead.request.target.name,
			status: "queued",
		};
	return { kind: "worker" };
}

/**
 * Why a queued resource job has not started, from what the worker claims
 * it by (`refreshResourceJobs`): no job runs while a deploy of its project
 * does; on one instance, one job runs at a time, oldest first (a delete
 * waits behind its create); and a deploy that can start does so first in
 * a pass (runs are claimed before resource jobs), unless the project's
 * resource work holds it (`projectsWithActiveResourceJobs`). Said as what
 * must end first, in the same words as a queued deploy's (`waitingFor`):
 * a deploy running or about to, another job on the same instance (by its
 * name and action), or the worker. `jobs` and `runs` are stored newest
 * first.
 */
export function jobWaitingFor(
	job: ResourceJob,
	jobs: readonly ResourceJob[],
	runs: readonly Run[],
): WaitingFor | undefined {
	if (job.status !== "queued") return undefined;
	const { project } = job;
	const running = runs.find(
		(run) => run.status === "running" && run.request.project === project,
	);
	if (running)
		return {
			kind: "deploy",
			target: running.request.target.name,
			status: "running",
		};
	const stage = targetStage(job.owner);
	const at = jobs.findIndex((other) => other.id === job.id);
	// On the same instance: one running, or queued before it (further down the list).
	const ahead = jobs.find(
		(other, index) =>
			other.id !== job.id &&
			other.project === project &&
			other.kind === job.kind &&
			other.name === job.name &&
			targetStage(other.owner) === stage &&
			(other.status === "running" ||
				(other.status === "queued" && at >= 0 && index > at)),
	);
	if (ahead)
		return {
			kind: "resource",
			name: ahead.name,
			action: ahead.action,
			stage,
		};
	// A queued deploy starts first on the next pass, unless the project's resource work holds it.
	const held = jobs.some(
		(other) => other.project === project && holdsDeploys(other),
	);
	const queued = [...runs]
		.reverse()
		.find((run) => run.status === "queued" && run.request.project === project);
	if (queued && !held)
		return {
			kind: "deploy",
			target: queued.request.target.name,
			status: "queued",
		};
	return { kind: "worker" };
}

/** One piece of resource work a deploy of its project would wait for, as `heldBy` lists it. */
export type HeldBy = {
	readonly name: string;
	readonly action: ResourceAction;
	/** The environment or preview it is in. */
	readonly stage: string;
	/**
	 * A delete (or removal) waits behind it on the same instance: what it makes is taken away
	 * again, so a deploy waits for work on it to end, not for it to be ready.
	 */
	readonly removed?: true;
};

/**
 * Everything a deploy of `project` asked for now would wait for, by the
 * worker's own rule (`holdsDeploys`, as `waitingFor` says it once queued):
 * every job of the project running, or queued to make an instance, in any
 * of its environments, oldest first, each once. A deploy starts only once
 * all of them have ended (another deploy running aside).
 */
export function heldBy(
	project: string,
	jobs: readonly ResourceJob[],
): readonly HeldBy[] {
	const seen = new Set<string>();
	return [...jobs]
		.reverse()
		.filter((job) => job.project === project && holdsDeploys(job))
		.flatMap((job) => {
			const stage = targetStage(job.owner);
			const key = `${stage}\u0000${job.name}`;
			if (seen.has(key)) return [];
			seen.add(key);
			const removed = jobs.some(
				(other) =>
					other.project === project &&
					other.kind === job.kind &&
					other.name === job.name &&
					other.status === "queued" &&
					(other.action === "destroy" || other.action === "forget") &&
					targetStage(other.owner) === stage,
			);
			return [
				{
					name: job.name,
					action: job.action,
					stage,
					...(removed ? { removed: true as const } : {}),
				},
			];
		});
}
