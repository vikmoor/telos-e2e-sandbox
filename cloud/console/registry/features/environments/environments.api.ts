import { api, fail, ok } from "telos/api";
import {
	accessProblem,
	type DeploymentFootprint,
	type PreviewRecord,
	previewTarget,
	type ResourceRecord,
	sameRepository,
	type Target,
	targetStage,
	unresolvedAttempt,
	unresolvedAttemptProblem,
} from "telos/platform";
import { authorize } from "~registry/access/authorize.ts";
import type { Receipt } from "~registry/domain/catalog.ts";
import { github } from "~registry/ports/github/github.port.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import { readDocument } from "../config/documents.ts";
import { deploymentSettingsRevision } from "../config/settings.ts";
import { installationToken } from "../connections/github.api.ts";
import { projectFootprints } from "../deploys/footprints.ts";
import { accessProblems, liveDeploy } from "../deploys/live.ts";
import { resumeRollbacks } from "../deploys/rollback.ts";
import {
	destroyRequest,
	enqueue,
	listRuns,
	presentRun,
	type Run,
	submit,
} from "../deploys/runs.ts";
import { type DeploySummary, summarize, urlOf } from "../deploys/summary.ts";
import { project } from "../projects/projects.ts";
import { operatorRemoval, previewProblems } from "../pulls/removal.ts";
import { readinessIssues } from "../resources/readiness.ts";
import { inspectionCatalog, type Source } from "../resources/requirements.ts";
import { environmentTarget, projectTargets } from "./target.ts";

/** An environment of a project: declared in its configuration, deployed, or both. Previews are listed under their environment, not here. */
export type Environment = {
	readonly name: string;
	/** Whether the project's configuration document declares it. */
	readonly configured: boolean;
	/** What is live now; null once destroyed or never deployed. */
	readonly current: DeploySummary | null;
	readonly url: string | null;
	readonly branch: string | null;
	readonly previews: number;
	/** How many resources it holds. */
	readonly resources: number;
	/** Whether previews of it are enabled. */
	readonly previewsEnabled: boolean;
	/**
	 * What makes what is live there uncertain: a deploy of it that did not
	 * complete (`unresolvedAttempt`); and what it reaches through an access
	 * the records cannot vouch for (`accessProblems`: replaced since it was
	 * deployed, its record not ready, or no record on file), which is
	 * settled only once it is deployed again, never by itself.
	 */
	readonly problems: readonly string[];
};

/** A preview as its environment lists it: the record plus what is live. */
export type Preview = PreviewRecord & {
	readonly current: DeploySummary | null;
	readonly url: string | null;
	readonly expired: boolean;
	/** What blocks it (`previewProblems`): a base to repair, or no inputs to remove it with; a deploy of it that did not complete, which leaves what runs there uncertain; and an access the records cannot vouch for (`accessProblems`), its own instance's or a shared one's. */
	readonly problems: readonly string[];
};

/**
 * What a target's live state says beyond its receipt: a deploy of it that
 * did not complete, so what runs there is uncertain (`unresolvedAttempt`);
 * and each database whose access its live deploy was given the records
 * cannot vouch for (`accessProblems`), until it is deployed again.
 */
function liveProblems(
	target: Target,
	footprints: readonly DeploymentFootprint[],
	receipt: Receipt | undefined,
	instances: readonly ResourceRecord[],
): readonly string[] {
	const attempt = unresolvedAttempt(target, footprints, receipt);
	return [
		...(attempt ? [unresolvedAttemptProblem(attempt)] : []),
		...accessProblems(receipt, instances).map((drift) =>
			accessProblem(targetStage(target), drift),
		),
	];
}

/**
 * A project's previews: their records, plus one read from the newest
 * outstanding footprint (`projectFootprints`) of each preview left without
 * one, such as a deploy that applied after its preview was removed. That
 * reads as made by hand and already expired, as one read from a receipt
 * does (`previewRecordFromReceipt`), so it is listed under its base and an
 * operator can remove it (Remove preview), which tears down what the
 * attempt may have put up and retires its footprint.
 */
export async function previewsOf(
	name: string,
	outstanding?: readonly DeploymentFootprint[],
): Promise<readonly PreviewRecord[]> {
	const [records, footprints] = await Promise.all([
		hostPort.records.listPreviews(name),
		outstanding ?? projectFootprints(name),
	]);
	const left = new Map<string, PreviewRecord>();
	for (const { target, at } of [...footprints].sort((a, b) =>
		b.at.localeCompare(a.at),
	))
		if (
			target.kind === "preview" &&
			!left.has(target.name) &&
			!records.some((record) => record.name === target.name)
		)
			left.set(target.name, {
				name: target.name,
				environment: target.environment,
				origin: "manual",
				createdAt: at,
				expiresAt: at,
				resources: [],
			});
	return [...records, ...left.values()];
}

/** The environments of a project, as `environmentsOf` defines them, with previews counted under each. */
export const listEnvironments = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects/:project/environments",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async (input: { readonly project: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const [{ inventory, environments: found }, document] = await Promise.all([
			projectTargets(input.project),
			readDocument(input.project),
		]);
		const receipts = inventory.receipts as readonly Receipt[];
		const environments: Environment[] = found.map((found) => {
			const receipt = receipts.find(
				(candidate) => candidate.stage === found.name,
			);
			const current = receipt ? summarize(receipt) : null;
			const spec = document.environments[found.name];
			return {
				name: found.name,
				configured: found.configured,
				current,
				url: urlOf(current ?? undefined) ?? null,
				branch: spec?.branch ?? null,
				previews: found.previews,
				resources: found.resources,
				previewsEnabled: spec?.previews !== undefined,
				problems: liveProblems(
					{ kind: "environment", name: found.name },
					inventory.footprints,
					receipt,
					inventory.instances,
				),
			};
		});
		return ok({ environments, problems: document.problems });
	},
);

/** The previews of one environment, with what each has live and whether its lifetime has passed. */
export const listPreviews = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects/:project/environments/:environment/previews",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async (input: { readonly project: string; readonly environment: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const receipts = (await hostPort.records.listReceipts(
			input.project,
		)) as Receipt[];
		const now = Date.now();
		const runs = await listRuns();
		const instances = await hostPort.records.listResources(input.project);
		const footprints = await projectFootprints(input.project, { receipts });
		const previews: Preview[] = [];
		for (const preview of await previewsOf(input.project, footprints)) {
			if (preview.environment !== input.environment) continue;
			const receipt = receipts.find((r) => r.stage === preview.name);
			const current = receipt ? summarize(receipt) : null;
			previews.push({
				...preview,
				current,
				url: urlOf(current ?? undefined) ?? null,
				expired: new Date(preview.expiresAt).getTime() <= now,
				problems: [
					...(await previewProblems(runs, input.project, preview, instances)),
					...liveProblems(
						previewTarget(preview),
						footprints,
						receipt,
						instances,
					),
				],
			});
		}
		return ok({ previews });
	},
);

/** One preview by name, with its base environment, for pages that open it directly. */
export const getPreview = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects/:project/previews/:preview",
		errors: { unauthorized: 401, forbidden: 403, notFound: 404 },
	},
	async (input: { readonly project: string; readonly preview: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const found = (await previewsOf(input.project)).find(
			(preview) => preview.name === input.preview,
		);
		if (!found)
			return fail(
				"notFound",
				`${input.project} has no preview ${input.preview}`,
			);
		const receipt = (await hostPort.records.getReceipt(
			input.project,
			input.preview,
		)) as Receipt | undefined;
		const current = receipt ? summarize(receipt) : null;
		const preview: Preview = {
			...found,
			current,
			url: urlOf(current ?? undefined) ?? null,
			expired: new Date(found.expiresAt).getTime() <= Date.now(),
			problems: await (async () => {
				const runs = await listRuns();
				const instances = await hostPort.records.listResources(input.project);
				return [
					...(await previewProblems(runs, input.project, found, instances)),
					...liveProblems(
						previewTarget(found),
						await projectFootprints(input.project),
						receipt,
						instances,
					),
				];
			})(),
		};
		return ok({ preview });
	},
);

/**
 * Remove a preview on an operator's confirmed request (`confirm` is the
 * preview's name): the way out for a preview the console does not remove
 * on its own, such as one with no inputs on record whose receipt does not
 * prove its settings, one blocked for repair, or one left with only a
 * footprint (`previewsOf`). It runs with the
 * preview's retained inputs when there are any, else inputs built from
 * what is known now (`operatorRemoval`), queued as made by hand. Refused,
 * saying what is missing, only when not even that is known. A removal of
 * it already queued or running is returned rather than queued again.
 */
export const removePreview = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/projects/:project/previews/:preview/remove",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			notFound: 404,
			unconfirmed: 422,
			unavailable: 422,
		},
	},
	async (input: {
		readonly project: string;
		readonly preview: string;
		readonly confirm: string;
	}) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		// A preview left with only a footprint is removed as one read from it (`previewsOf`).
		const record = (await previewsOf(input.project)).find(
			(preview) => preview.name === input.preview,
		);
		if (!record)
			return fail(
				"notFound",
				`${input.project} has no preview ${input.preview}`,
			);
		if (input.confirm !== record.name)
			return fail(
				"unconfirmed",
				`Type ${record.name} to confirm removing this preview.`,
			);
		const runs = await listRuns();
		const active = runs.find(
			(run) =>
				run.request.project === input.project &&
				run.request.action === "destroy" &&
				run.request.target.kind === "preview" &&
				run.request.target.name === record.name &&
				(run.status === "queued" || run.status === "running"),
		);
		if (active) return ok({ deploy: presentRun(active) });
		const outcome = await operatorRemoval(runs, input.project, record);
		if ("problem" in outcome) return fail("unavailable", outcome.problem);
		// Made by hand: an operator asked for it, so it is neither a pull request's closing nor an expiry.
		const run = await submit(outcome.removal);
		return ok({ deploy: presentRun(run) });
	},
);

/** Deploy an environment from the workspace: the executor builds the environment's branch, or the repository's default branch. */
export const deployEnvironment = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/projects/:project/environments/:environment/deploy",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			notLinked: 422,
			noEnvironment: 404,
			notInstalled: 404,
			notEnvironment: 422,
			notReady: 409,
		},
	},
	async (input: { readonly project: string; readonly environment: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const target = await environmentTarget(input.project, input.environment);
		if (target.kind === "preview")
			return fail(
				"notEnvironment",
				`${input.environment} is a preview of ${target.environment}; it deploys from its pull request.`,
			);
		const found = await project(input.project);
		if (!found?.repository)
			return fail(
				"notLinked",
				`${input.project} has no repository; set one under its Settings`,
			);
		const document = await readDocument(input.project);
		const spec = document.environments[input.environment];
		if (!spec?.branch)
			return fail(
				"noEnvironment",
				`${input.project} has no environment named ${input.environment}`,
			);
		const token = await installationToken();
		if (!token)
			return fail(
				"notInstalled",
				"Install the GitHub App on the repository first",
			);
		const branch =
			spec.branch ??
			(await github.installationRepositories(token)).find((r) =>
				sameRepository(r.fullName, found.repository),
			)?.defaultBranch ??
			"main";
		const sha = await github.branchHead(token, found.repository, branch);
		const source = {
			project: input.project,
			repository: found.repository,
			directory: found.directory ?? ".",
			sha,
		};
		// The same deploy asked for again (another press of Deploy) is the one already queued:
		// same target, commit, and deployment settings, and the newest request queued for the
		// target, so nothing queued after it (a rollback, say) runs last instead. A rollback is
		// never it, and one running is not either: deploying again once it ends is a request of
		// its own. Either way, deploying by hand ends a rollback.
		if (document.config) {
			const settingsRevision = deploymentSettingsRevision(
				document.config,
				target,
			);
			// Runs are newest first: the first queued for the target is the one that runs last.
			const newest = (await listRuns()).find(
				(run) =>
					run.status === "queued" &&
					run.request.project === input.project &&
					targetStage(run.request.target) === targetStage(target) &&
					run.request.target.kind === target.kind,
			);
			if (
				newest &&
				newest.request.action === "deploy" &&
				!newest.request.rollback &&
				sameRepository(newest.request.source.repository, source.repository) &&
				newest.request.source.directory === source.directory &&
				newest.request.source.sha === sha &&
				newest.request.settingsRevision === settingsRevision
			) {
				await resumeRollbacks(input.project, target);
				return ok({ deploy: presentRun(newest) });
			}
		}
		// Refused when its run would certainly fail before building: the requirements of this
		// exact commit are read and not met (a name nothing answers, a database that failed or
		// is being deleted, a missing secret). A database the console is still making is not
		// refused: the run waits for that work, and then checks again. Unread requirements are
		// read by the deploy itself.
		const problems = await blockingProblems(source, target, document.config);
		if (problems.length)
			return fail(
				"notReady",
				`${input.environment} is not ready to deploy: ${problems.join(" ")}`,
			);
		const run: Run = await enqueue({
			action: "deploy",
			project: input.project,
			target,
			origin: "manual",
			repository: found.repository,
			directory: found.directory ?? ".",
			sha,
			branch,
		});
		// Deploying by hand moves the environment forward again, which ends a rollback.
		await resumeRollbacks(input.project, target);
		return ok({ deploy: presentRun(run) });
	},
);

/**
 * What would fail a deploy of `target` from `source` with the settings as
 * they are now, as the run would find it before building
 * (`readinessIssues`), leaving out what the run waits for (a database the
 * console's queued or running work is making); nothing when its
 * requirements are not read yet. Reading readiness is a courtesy to the
 * person asking: if it cannot be read, the deploy is queued as before and
 * its run checks again.
 */
async function blockingProblems(
	source: Source,
	target: Target,
	config: Awaited<ReturnType<typeof readDocument>>["config"],
): Promise<readonly string[]> {
	if (!config) return [];
	try {
		const catalog = await inspectionCatalog(source).catch(() => undefined);
		if (!catalog) return [];
		const issues = await readinessIssues(
			source.project,
			target,
			config,
			catalog,
		);
		return issues.filter((found) => !found.waits).map((found) => found.message);
	} catch {
		return [];
	}
}

/** Explicit teardown uses the inputs that created the resources. */
export const destroyEnvironment = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/projects/:project/environments/:environment/destroy",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			unavailable: 422,
			notEnvironment: 422,
		},
	},
	async (input: { readonly project: string; readonly environment: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const target = await environmentTarget(input.project, input.environment);
		if (target.kind === "preview")
			return fail(
				"notEnvironment",
				`${input.environment} is a preview of ${target.environment}; it is removed when its pull request closes or it expires.`,
			);
		const { environments } = await readDocument(input.project);
		if (environments[input.environment]?.deploy === "on-push")
			return fail(
				"unavailable",
				"Turn off automatic deployments before removing this environment.",
			);
		if (
			(await hostPort.records.listPreviews(input.project)).some(
				(p) => p.environment === input.environment,
			)
		)
			return fail(
				"unavailable",
				"Remove this environment's previews first: close their pull requests, or remove each on its page (Remove preview).",
			);
		const runs = (await listRuns()).filter(
			(r) => r.request.project === input.project,
		);
		if (runs.some((r) => r.status === "queued" || r.status === "running"))
			return fail(
				"unavailable",
				"Wait for this project's active deployments to finish.",
			);
		const receipt = await hostPort.records.getReceipt(
			input.project,
			input.environment,
		);
		// Teardown runs with the inputs of what is live there now, or, with nothing live, of the deploy
		// that did not complete and may have put something up, or the removal that did not complete
		// (its footprint is outstanding).
		const live = liveDeploy(runs, receipt, target);
		const uncertain =
			receipt === undefined
				? unresolvedAttempt(
						target,
						await projectFootprints(input.project),
						undefined,
					)
				: undefined;
		const previous =
			live?.kind === "run"
				? live.run
				: // A removal that failed is removed again with its own inputs.
					runs.find((run) => run.id === uncertain?.attempt);
		if (!previous)
			return fail(
				"unavailable",
				"Deploy this environment through the console before removing it, so its exact deployment inputs are recorded.",
			);
		const run = await submit(destroyRequest(previous.request));
		return ok({ deploy: presentRun(run) });
	},
);
