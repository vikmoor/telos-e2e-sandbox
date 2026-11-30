import { api, fail, ok } from "telos/api";
import { authorize } from "~registry/access/authorize.ts";
import { readDocument } from "../config/documents.ts";
import { environmentTarget } from "../environments/target.ts";
import { readHistory } from "./history.ts";
import {
	blocked,
	migrationsSince,
	resumeRollbacks,
	rollbackChoices,
	rollbackState,
	same,
	settingsDiffer,
} from "./rollback.ts";
import {
	listRuns,
	presentRun,
	type Run,
	rollbackRequest,
	submit,
} from "./runs.ts";

const choice = (run: Run) => ({
	id: run.id,
	sha: run.request.source.sha,
	branch: run.request.source.branch ?? null,
	deployedAt:
		run.status === "succeeded" || run.status === "failed"
			? run.finishedAt
			: run.createdAt,
	/** The deploy's deployment-settings revision. */
	settingsRevision: run.request.settingsRevision,
});

/**
 * What an environment can be rolled back to: the live deploy, the earlier
 * successful deploys that differ from it, and for each what would not come
 * back with it. Also whether the environment is rolled back now, and
 * whether a rollback of it is queued or running.
 */
export const rollbackOptions = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects/:project/environments/:environment/rollback",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async (input: { readonly project: string; readonly environment: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const target = await environmentTarget(input.project, input.environment);
		// A preview is never rolled back: it follows its pull request.
		if (target.kind === "preview")
			return ok({
				live: null,
				candidates: [],
				rolledBack: null,
				pending: null,
				automatic: false,
				paused: false,
			});
		const runs = await listRuns();
		const [{ live, candidates }, state, document, history] = await Promise.all([
			rollbackChoices(input.project, target, runs),
			rollbackState(input.project, target, runs),
			readDocument(input.project),
			readHistory(input.project),
		]);
		const { rolledBack } = state;
		const [pending] = state.pending;
		const automatic =
			document.environments[input.environment]?.deploy === "on-push";
		const saved = document.config;
		return ok({
			live: live ? choice(live) : null,
			candidates: live
				? await Promise.all(
						candidates.map(async (run) => ({
							...choice(run),
							/** Whether it was deployed with settings other than the ones saved now. */
							settingsDiffer: settingsDiffer(run, saved),
							/** Migrations applied since, which stay applied. Null when that cannot be determined. */
							migrations: await migrationsSince(
								input.project,
								runs,
								history,
								run,
							),
							blocked: blocked(run) ?? null,
						})),
					)
				: [],
			rolledBack: rolledBack ?? null,
			/** A rollback queued or running: the deploy it makes live again, and its commit. */
			pending: pending?.request.rollback
				? { to: pending.request.rollback.of, sha: pending.request.source.sha }
				: null,
			/** Whether this environment deploys on push, which a rollback pauses. */
			automatic,
			/** Whether deploys on push are waiting because of a rollback, done or pending. */
			paused: (!!rolledBack || !!pending) && automatic,
		});
	},
);

/** Make an earlier successful deploy live again: a new deploy with its commit and the settings it was deployed with. */
export const rollbackDeploy = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/projects/:project/deploys/:id/rollback",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			notFound: 404,
			conflict: 409,
			blocked: 422,
		},
	},
	async (input: { readonly project: string; readonly id: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const runs = await listRuns();
		const target = runs.find(
			(run) => run.id === input.id && run.request.project === input.project,
		);
		if (!target)
			return fail(
				"notFound",
				"That deploy's inputs are no longer on record, so it cannot be rolled back to.",
			);
		const environment = target.request.target;
		if (environment.kind !== "environment")
			return fail(
				"blocked",
				"A preview follows its pull request. Push a revert to it instead.",
			);
		const { live, candidates } = await rollbackChoices(
			input.project,
			environment,
			runs,
		);
		if (live?.id === target.id)
			return fail("conflict", "That deploy is the one live now.");
		const candidate = candidates.find(
			(run) => run.id === target.id || same(run, target),
		);
		if (!candidate)
			return fail(
				"conflict",
				target.status === "succeeded" && target.request.action === "deploy"
					? "That deploy has the same commit and settings as the one live now."
					: "Only a deploy that succeeded can be rolled back to.",
			);
		const reason = blocked(candidate);
		if (reason) return fail("blocked", reason);
		// Deploys on push wait while it is queued or running, and once it succeeds, until resumed.
		const run = await submit(
			rollbackRequest(candidate.request, environment, candidate.id),
		);
		return ok({ deploy: presentRun(run) });
	},
);

/** End a rollback, and any requested before now. Nothing is queued here: deploys on push start again on the worker's next pass, which deploys the branch's head again when what is live is no longer it. */
export const resumeDeploys = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/projects/:project/environments/:environment/resume",
		errors: { unauthorized: 401, forbidden: 403, notEnvironment: 422 },
	},
	async (input: { readonly project: string; readonly environment: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const target = await environmentTarget(input.project, input.environment);
		if (target.kind === "preview")
			return fail(
				"notEnvironment",
				`${input.environment} is a preview of ${target.environment}; a preview is never rolled back, so there is nothing to resume.`,
			);
		await resumeRollbacks(input.project, target);
		return ok({ resumed: true });
	},
);
