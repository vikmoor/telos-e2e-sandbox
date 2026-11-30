import { api, fail, ok } from "telos/api";
import { authorize } from "~registry/access/authorize.ts";
import { type CatalogChange, diffCatalogs } from "~registry/domain/diff.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import { admitWork } from "../projects/admission.ts";
import { cleanupPreviews } from "../pulls/workflow.ts";
import { listResourceJobs } from "../resources/jobs.ts";
import { requestInspection } from "../resources/requirements.ts";
import { readHistory } from "./history.ts";
import { retryRefusal } from "./retry.ts";
import { failRunByOperator, listRuns, presentRun, submit } from "./runs.ts";
import { waitingFor } from "./waiting.ts";

export const listDeploys = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects/:project/deploys",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async (input: {
		readonly project: string;
		/** Only this environment's (or preview's) deploys. */
		readonly environment?: string;
		readonly limit?: number;
	}) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const all = await listRuns();
		const jobs = all.some((run) => run.status === "queued")
			? await listResourceJobs()
			: [];
		// Whether the retry route accepts each run (`retryRefusal`): an archived one is never retried.
		// A queued one says what it waits for (`waitingFor`).
		const current = all.map((run) => {
			const refusal = retryRefusal(all, run);
			const waiting = waitingFor(run, all, jobs);
			return {
				...presentRun(run),
				retryable: !refusal,
				...(refusal ? { retryRefusal: refusal.message } : {}),
				...(waiting ? { waitingFor: waiting } : {}),
			};
		});
		// Declared, so the runs in flight keep what only they say (`retryable`, `waitingFor`) in the
		// listed type rather than being folded into the archived entries' wider one.
		type Listed =
			| (typeof current)[number]
			| Awaited<ReturnType<typeof readHistory>>[number];
		const runs: readonly Listed[] = [
			...current,
			...(await readHistory(input.project)).filter(
				(d) => !current.some((r) => r.id === d.id),
			),
		].filter(
			(run) =>
				run.project === input.project &&
				(!input.environment ||
					(run.kind !== "reap" && run.target.name === input.environment)),
		);
		const deploys = [...runs].sort((a, b) =>
			b.createdAt.localeCompare(a.createdAt),
		);
		return ok({ deploys: deploys.slice(0, input.limit ?? 100) });
	},
);

/**
 * Run the latest attempt for a target again as a new one: same action,
 * target, commit, and frozen settings. Only what `retryRefusal` allows: an
 * earlier deploy is never made live again this way (roll back to it).
 */
export const retryDeploy = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/projects/:project/deploys/:id/retry",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			notFound: 404,
			stillRunning: 409,
			notLatest: 409,
			blocked: 422,
		},
	},
	async (input: { readonly project: string; readonly id: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const runs = await listRuns();
		const previous = runs.find(
			(run) => run.id === input.id && run.request.project === input.project,
		);
		if (!previous)
			return fail(
				"notFound",
				`No deploy ${input.id} the workspace ran for ${input.project}`,
			);
		const refusal = retryRefusal(runs, previous);
		if (refusal)
			return fail(
				// A removal's refusal keeps the error it always had.
				refusal.kind === "running" || previous.request.action === "destroy"
					? "stillRunning"
					: "notLatest",
				refusal.message,
			);
		// No new reading or run for a project being forgotten.
		await admitWork(input.project);
		if (previous.status === "failed" && previous.phase === "requirements")
			await requestInspection(
				{
					project: input.project,
					repository: previous.request.source.repository,
					directory: previous.request.source.directory,
					sha: previous.request.source.sha,
				},
				true,
			);
		try {
			const run = await submit(previous.request);
			return ok({ deploy: presentRun(run) });
		} catch (error) {
			// Refused before it is queued: a preview's base changed, or it is blocked for repair.
			return fail("blocked", (error as Error).message);
		}
	},
);

/**
 * Mark a deploy in flight as failed, by the one rule for ending work in
 * flight (`failRunByOperator`): one that has asked for no build (queued,
 * or still reading requirements or checking settings) is cancelled, and
 * reads as having changed nothing; one whose build could be neither found
 * nor shown not to exist (its start is being recovered) is forced, and
 * counts as one that may have built: what it may have handed over is kept
 * on record (footprints). Either releases its project; the response says
 * which (`act`). Refused for any other run, which ends on its own.
 */
export const failDeploy = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/projects/:project/deploys/:id/fail",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			notFound: 404,
			notRecovering: 409,
		},
	},
	async (input: { readonly project: string; readonly id: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const run = (await listRuns()).find(
			(candidate) =>
				candidate.id === input.id &&
				candidate.request.project === input.project,
		);
		if (!run)
			return fail(
				"notFound",
				`No deploy ${input.id} the workspace ran for ${input.project}`,
			);
		const ended = await failRunByOperator(input.id, input.project);
		if (!ended)
			return fail(
				"notRecovering",
				"Only a deploy that has not asked for its build, or whose build cannot be found, can be marked as failed; this one ends on its own.",
			);
		return ok({ deploy: presentRun(ended.run), act: ended.act });
	},
);

/** Compatibility route for manual expiry cleanup; no bulk deployment job. */
export const reapPreviews = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/projects/:project/previews/reap",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async (input: { readonly project: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const { queued, blocked } = await cleanupPreviews(input.project);
		return ok({ queued, blocked });
	},
);

/** What changed in the catalog between a recorded deploy and the one before it. */
export const deployDiff = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects/:project/environments/:environment/deploys/:id/diff",
		errors: { unauthorized: 401, forbidden: 403, deployNotFound: 404 },
	},
	async (input: {
		readonly project: string;
		readonly environment: string;
		/** The deploy time, as the receipt's id. */
		readonly id: string;
	}) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const deploys = await hostPort.records.listDeploys(
			input.project,
			input.environment,
		);
		const index = deploys.findIndex((deploy) => deploy.deployedAt === input.id);
		const deploy = deploys[index];
		if (!deploy) {
			return fail(
				"deployNotFound",
				`No recorded deploy ${input.id} on ${input.project}/${input.environment}`,
			);
		}
		const previous = deploys[index + 1];
		const after = await hostPort.records.getCatalog(
			input.project,
			deploy.catalogFingerprint,
		);
		const before = previous
			? await hostPort.records.getCatalog(
					input.project,
					previous.catalogFingerprint,
				)
			: undefined;
		const complete = Boolean(after && (before || !previous));
		const changes: CatalogChange[] = complete
			? diffCatalogs(before ?? {}, after)
			: [];
		return ok({
			before: previous
				? {
						id: previous.deployedAt,
						catalogFingerprint: previous.catalogFingerprint,
					}
				: null,
			after: {
				id: deploy.deployedAt,
				catalogFingerprint: deploy.catalogFingerprint,
			},
			/** False when a catalog was never recorded, so the diff cannot be computed. */
			complete,
			changes,
		});
	},
);
