import { clock } from "telos/clock";
import {
	type PreviewTarget,
	previewExists,
	previewRepairProblem,
	pullRequestPreviewName,
	type SourceIdentity,
	sameRepository,
	sameSource,
	sourceIdentity,
} from "telos/platform";
import { failedBeforeBuild } from "~registry/domain/execution.ts";
import type { PullRequest } from "~registry/ports/github/github.port.ts";
import { github } from "~registry/ports/github/github.port.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import { readDocument } from "../config/documents.ts";
import { deploymentSettingsRevision } from "../config/settings.ts";
import { type ArchivedDeploy, readHistory } from "../deploys/history.ts";
import { rollbackState } from "../deploys/rollback.ts";
import {
	type AutomaticKey,
	appToken,
	checkName,
	closedRun,
	type Deploy,
	deliveredAs,
	enqueue,
	expiredRun,
	listRuns,
	previewRemoval,
	type Run,
	sourceProblem,
	submit,
} from "../deploys/runs.ts";
import {
	previewSource,
	projectSource,
	requestSource,
} from "../deploys/sources.ts";
import type { Trigger } from "../deploys/triggers.ts";
import type { Project } from "../projects/projects.ts";
import { requestInspection } from "../resources/requirements.ts";
import { previewBase } from "./policy.ts";
import { previewProblems, removalOf } from "./removal.ts";
import {
	approvalHolds,
	confirmApproval,
	readApproval,
	reviewContext,
	revoke,
} from "./reviews.ts";

/** An automatic deploy's trigger, without the run that may make it unique, and with the source it deploys. */
type Automatic =
	| (Omit<Extract<Trigger, { kind: "push" }>, "after" | "source"> & Sourced)
	| (Omit<Extract<Trigger, { kind: "pull" }>, "after" | "source"> & Sourced);
type Sourced = { readonly source: SourceIdentity };

/** Whether `trigger` is `wanted` apart from its source and revision: the same target and commit, and for a pull request the same reopening. */
const alikeTo = (wanted: Automatic) => (trigger: Trigger) =>
	trigger.kind === "push"
		? wanted.kind === "push" &&
			trigger.environment === wanted.environment &&
			trigger.sha === wanted.sha
		: trigger.kind === "pull" &&
			wanted.kind === "pull" &&
			trigger.number === wanted.number &&
			trigger.sha === wanted.sha &&
			trigger.reopened === wanted.reopened;

/**
 * The trigger of an automatic deploy, or undefined when it is already
 * requested: the newest run alike to it (`alikeTo`) deployed this source
 * and this settings revision, and nothing else has been deployed to a
 * push's environment since (`supersededBy`). Only the newest counts:
 * settings or a project's source changed and then changed back deploy
 * again. The newest is the run store's; with none there, the newest of
 * `archived`, since a run compacted out of the store is still that
 * request. A key an earlier run already took is made unique with `after`
 * the newest run.
 */
export function automaticTrigger(
	runs: readonly Run[],
	project: string,
	wanted: Automatic,
	archived: readonly ArchivedDeploy[] = [],
): Trigger | undefined {
	const alike = alikeTo(wanted);
	// Runs are kept newest first.
	const newest = runs.find(
		(run) => run.request.project === project && alike(run.trigger),
	);
	const requested: Requested | undefined = newest
		? {
				id: newest.id,
				createdAt: newest.createdAt,
				source: requestSource(newest.request),
				settingsRevision: newest.request.settingsRevision,
			}
		: archivedRequest(archived, project, alike);
	if (
		requested &&
		sameSource(requested.source, wanted.source) &&
		requested.settingsRevision === wanted.revision &&
		!supersededBy(runs, project, wanted, requested)
	)
		return undefined;
	// Any project's run with the key counts: the key is unique across the workspace.
	return newest && runs.some((run) => deliveredAs(run, wanted))
		? { ...wanted, after: newest.id }
		: wanted;
}

/** What an automatic request was, as `automaticTrigger` compares it: a run's, or an archived run's. */
type Requested = {
	readonly id: string;
	readonly createdAt: string;
	readonly source: SourceIdentity;
	readonly settingsRevision: string | undefined;
};

/** The newest archived run of `project` whose trigger is `alike`, as a request. */
function archivedRequest(
	archived: readonly ArchivedDeploy[],
	project: string,
	alike: (trigger: Trigger) => boolean,
): Requested | undefined {
	const [newest] = archived
		.filter(
			(entry): entry is Deploy & { readonly trigger: Trigger } =>
				entry.kind === "run" &&
				entry.project === project &&
				entry.trigger !== undefined &&
				alike(entry.trigger) &&
				entry.repository !== undefined,
		)
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	return newest?.repository
		? {
				id: newest.id,
				createdAt: newest.createdAt,
				source: sourceIdentity({
					repository: newest.repository,
					directory: newest.directory ?? ".",
				}),
				settingsRevision: newest.settingsRevision,
			}
		: undefined;
}

/**
 * The newest closing (a `closed` run) of pull request `number` from
 * `source` in `project`'s archived history: the run a reopening is keyed
 * by (`reopened`) once it has been compacted out of the run store. A
 * closing is newer than the deploy it follows, so it is looked for here
 * only when no run alike to the reopening's is in the store either.
 */
export function archivedClosure(
	archived: readonly ArchivedDeploy[],
	project: string,
	number: number,
	source: SourceIdentity,
): string | undefined {
	const [newest] = archived
		.filter(
			(entry): entry is Deploy & { readonly repository: string } =>
				entry.kind === "run" &&
				entry.project === project &&
				entry.trigger?.kind === "closed" &&
				entry.trigger.number === number &&
				entry.repository !== undefined &&
				sameSource(
					sourceIdentity({
						repository: entry.repository,
						directory: entry.directory ?? ".",
					}),
					source,
				),
		)
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	return newest?.id;
}

/** `automaticTrigger`, reading the project's archived history only when no run in the store is alike. */
async function automaticTriggerOf(
	runs: readonly Run[],
	project: string,
	wanted: Automatic,
): Promise<Trigger | undefined> {
	const trigger = automaticTrigger(runs, project, wanted);
	const alike = alikeTo(wanted);
	if (
		!trigger ||
		runs.some((run) => run.request.project === project && alike(run.trigger))
	)
		return trigger;
	return automaticTrigger(runs, project, wanted, await readHistory(project));
}

/**
 * The deploy that put something else up on a push's environment after the
 * push's own run: the newest successful deploy of that environment, when it
 * is newer than `requested` and deployed another commit, source, or
 * settings (a rollback since resumed, say). The head is then requested but
 * no longer what is live, so it is requested again. A deploy by hand of the
 * head itself supersedes nothing.
 */
function supersededBy(
	runs: readonly Run[],
	project: string,
	wanted: Automatic,
	requested: Pick<Requested, "id" | "createdAt">,
): Run | undefined {
	if (wanted.kind !== "push") return undefined;
	// Runs are kept newest first; one archived is older than every run after it.
	for (const run of runs) {
		if (run.id === requested.id || run.createdAt < requested.createdAt)
			return undefined;
		const { request } = run;
		if (
			request.project !== project ||
			request.action !== "deploy" ||
			request.target.kind !== "environment" ||
			request.target.name !== wanted.environment ||
			run.status !== "succeeded"
		)
			continue;
		return request.source.sha === wanted.sha &&
			sameSource(requestSource(request), wanted.source) &&
			request.settingsRevision === wanted.revision
			? undefined
			: run;
	}
	return undefined;
}

/** The parts of an automatic trigger's delivery key its request does not hold. */
function keyOf(trigger: Trigger): AutomaticKey | undefined {
	if (trigger.kind !== "push" && trigger.kind !== "pull") return undefined;
	return {
		revision: trigger.revision,
		...(trigger.kind === "pull" && trigger.reopened !== undefined
			? { reopened: trigger.reopened }
			: {}),
		...(trigger.after !== undefined ? { after: trigger.after } : {}),
	};
}

/**
 * Bring a pull request's preview in line with the pull request: remove it
 * once closed, deploy each new head or settings revision, and, when the
 * pull request now targets another environment's branch than the preview's
 * base, remove the preview first. A preview's base never changes: the
 * removal runs with inputs on its recorded base, as the pull request's
 * closing would (a `closed` trigger following its newest deploy), and once
 * it is gone the next pass deploys the pull request as a new preview of
 * its new base, as after a reopening. A removal that fails stays visible
 * with a retry, and nothing is deployed on the new base until it is gone.
 */
export async function queuePull(
	found: Project,
	pull: PullRequest,
	force = false,
): Promise<void> {
	const source = projectSource(found);
	if (!found.repository || !source) return;
	const { config, environments } = await readDocument(found.name);
	const runs = await listRuns();
	const name = pullRequestPreviewName(pull.number);
	// A pull request's number is one only within its repository: this pull request's runs are those of the project's source.
	const ofThisPull = (r: Run) =>
		r.request.project === found.name &&
		r.request.source.number === pull.number &&
		sameSource(requestSource(r.request), source);
	const previous = runs.find(
		(r) => ofThisPull(r) && r.request.action === "deploy",
	);
	const record = await hostPort.records.getPreview(found.name, name);
	// A preview made from another source, or one nothing says, is not this pull request's: it is neither deployed nor removed for it (`closeOwnPreviews` removes it when its own pull request closes).
	const foreign =
		record && sourceProblem(record, previewSource(record), source);
	if (foreign) {
		if (force) throw new Error(foreign);
		return;
	}
	/**
	 * Remove the preview as its pull request's closing does, only while it
	 * exists (`previewExists`: one that expired, was removed by hand, or
	 * whose only deploy changed nothing, is not removed again), with inputs
	 * on its recorded base when it has a record. One left with only its
	 * instances is removed with the inputs of the pull request's newest
	 * deploy that ran.
	 */
	const close = async () => {
		if (!previous) return;
		const instances = record
			? []
			: await hostPort.records.listResources(found.name);
		if (!previewExists(name, record, instances)) return;
		const ran = runs.find(
			(r) =>
				ofThisPull(r) && r.request.action === "deploy" && !failedBeforeBuild(r),
		);
		const removal = record
			? await removalOf(runs, found.name, record)
			: ran && previewRemoval(ran.request);
		if (removal) await submit(...closedRun(removal, previous.id));
	};
	if (pull.state === "closed") {
		await close();
		return;
	}
	const from = previewBase(environments, pull);
	if (!from || !config) return;
	if (record && record.environment !== from) {
		await close();
		if (force)
			throw new Error(
				`Preview ${name} belongs to environment ${record.environment}, and this pull request now targets ${from}'s branch. It is removed first; Telos deploys the pull request on ${from} once it is gone.`,
			);
		return;
	}
	// A preview blocked for repair is only removed: its problem is reported by `cleanupPreviews`, and a deploy asked for by hand is refused by `submit`.
	if (
		!force &&
		record &&
		previewRepairProblem(
			record,
			await hostPort.records.listResources(found.name),
		)
	)
		return;
	const target = { kind: "preview", name, environment: from } as const;
	const revision = deploymentSettingsRevision(config, target);
	const closure = runs.find(
		(r) => ofThisPull(r) && r.trigger.kind === "closed",
	);
	const wanted: Automatic = {
		kind: "pull",
		number: pull.number,
		sha: pull.sha,
		revision,
		source,
		...(closure ? { reopened: closure.id } : {}),
	};
	const trigger = await pullTrigger(runs, found.name, wanted, !closure);
	if (!force && !trigger) return;
	const token = await appToken();
	if (!token) return;
	await github.createCheckRun(token, found.repository, {
		sha: pull.sha,
		name: checkName(found.name),
		status: "in_progress",
		title: "Preview and approval required",
		summary: "Telos will deploy this revision for review.",
	});
	if (
		await previewLimitReached(
			runs,
			found.name,
			target,
			environments[from]?.previews?.max,
		)
	) {
		if (force)
			throw new Error(
				"The preview limit has been reached. Close a preview before requesting another.",
			);
		return;
	}
	const automatic = !force && trigger ? keyOf(trigger) : undefined;
	await enqueue({
		project: found.name,
		target,
		action: "deploy",
		origin: "pr",
		repository: found.repository,
		directory: found.directory ?? ".",
		sha: pull.sha,
		branch: pull.branch,
		number: pull.number,
		// A forced redeploy was asked for by hand: it is not the automatic deploy of this commit.
		...(automatic ? { automatic } : {}),
	});
}

/**
 * A pull request's automatic trigger (`automaticTriggerOf`). With no
 * closing in the store (`unclosed`) and no run alike, the closing's run may
 * have been compacted out: the reopening is keyed by it from archived
 * history.
 */
async function pullTrigger(
	runs: readonly Run[],
	project: string,
	wanted: Automatic & { readonly kind: "pull" },
	unclosed: boolean,
): Promise<Trigger | undefined> {
	const trigger = await automaticTriggerOf(runs, project, wanted);
	if (
		trigger ||
		!unclosed ||
		runs.some(
			(r) => r.request.project === project && alikeTo(wanted)(r.trigger),
		)
	)
		return trigger;
	const archived = await readHistory(project);
	const reopened = archivedClosure(
		archived,
		project,
		wanted.number,
		wanted.source,
	);
	return reopened
		? automaticTrigger(runs, project, { ...wanted, reopened }, archived)
		: undefined;
}

/** Whether deploying `target` would exceed its environment's preview limit (`max`): previews on record and in flight count. */
async function previewLimitReached(
	runs: readonly Run[],
	project: string,
	target: PreviewTarget,
	max: number | undefined,
): Promise<boolean> {
	if (max === undefined) return false;
	const records = await hostPort.records.listPreviews(project);
	const active = new Set([
		...records
			.filter((p) => p.environment === target.environment)
			.map((p) => p.name),
		...runs
			.filter(
				(r) =>
					r.request.project === project &&
					(r.status === "queued" || r.status === "running") &&
					r.request.target.kind === "preview" &&
					r.request.target.environment === target.environment,
			)
			.map((r) => r.request.target.name),
	]);
	return !active.has(target.name) && active.size >= max;
}

/**
 * Missed webhooks are repaired by comparing current GitHub state with
 * durable requests. Returns what blocks the project's previews
 * (`cleanupPreviews`), for the worker's result.
 */
export async function reconcileProject(
	found: Project,
): Promise<readonly string[]> {
	const source = projectSource(found);
	if (!found.repository || !source) return [];
	const token = await appToken();
	if (!token) return [];
	const { config, environments } = await readDocument(found.name);
	for (const [name, spec] of Object.entries(environments)) {
		if (!spec.branch) continue;
		const sha = await github.branchHead(token, found.repository, spec.branch);
		await requestInspection({
			project: found.name,
			repository: found.repository,
			directory: found.directory ?? ".",
			sha,
		});
		if (spec.deploy !== "on-push") continue;
		// A rolled-back environment stays where it was put until someone resumes it,
		// and a push does not race a rollback that is queued or running.
		const rollback = await rollbackState(found.name, {
			kind: "environment",
			name,
		});
		if (rollback.rolledBack || rollback.pending.length > 0) continue;
		const revision = deploymentSettingsRevision(config, {
			kind: "environment",
			name,
		});
		const trigger = await automaticTriggerOf(await listRuns(), found.name, {
			kind: "push",
			environment: name,
			sha,
			revision,
			source,
		});
		const automatic = trigger && keyOf(trigger);
		if (automatic)
			await enqueue({
				project: found.name,
				target: { kind: "environment", name },
				action: "deploy",
				origin: "branch",
				repository: found.repository,
				directory: found.directory ?? ".",
				sha,
				branch: spec.branch,
				automatic,
			});
	}
	const pulls = await github.pullRequests(token, found.repository);
	for (const pull of pulls) {
		await queuePull(found, pull);
		const approval = await readApproval(found.name, pull.number);
		// The check follows the record: revoked once it no longer holds, written once when stored
		// before its check was (`unchecked`). With no record no success check was written.
		if (approval) {
			const context = await reviewContext(found.name, pull.number);
			if (!approvalHolds(approval, context))
				await revoke(
					found.name,
					pull.number,
					pull.sha,
					found.repository,
					token,
				);
			else if (approval.unchecked)
				await confirmApproval(
					found.name,
					pull.number,
					approval,
					found.repository,
					token,
				);
		}
	}
	const runs = (await listRuns()).filter(
		(r) => r.request.project === found.name,
	);
	// Pull requests of this repository: a number deployed from another source is another pull request.
	const numbers = new Set(
		runs
			.filter(
				(r) =>
					r.request.action === "deploy" &&
					sameSource(requestSource(r.request), source),
			)
			.map((r) => r.request.source.number)
			.filter((n): n is number => n !== undefined),
	);
	for (const number of numbers)
		if (!pulls.some((p) => p.number === number))
			await queuePull(
				found,
				await github.pullRequest(token, found.repository, number),
			);
	await closeOwnPreviews(found.name, source, token, pulls);
	return (await cleanupPreviews(found.name)).blocked;
}

/**
 * Remove each pull request's preview made from another source than the
 * project's (it was pointed at another repository or directory since)
 * once its own pull request closes: the pull request of its number in the
 * repository it was made from, read there. It is removed with its own
 * inputs (`removalOf`), as its pull request's closing always removed it,
 * and only when it has a deploy on record for the closing to follow; one
 * whose source nothing says waits for its expiry, or an operator.
 */
async function closeOwnPreviews(
	project: string,
	current: SourceIdentity,
	token: string,
	open: readonly PullRequest[],
): Promise<void> {
	const runs = await listRuns();
	for (const record of await hostPort.records.listPreviews(project)) {
		if (record.origin !== "pr") continue;
		const known = previewSource(record);
		if (known.kind !== "known" || sameSource(known.source, current)) continue;
		const { repository } = known.source;
		if (
			sameRepository(repository, current.repository) &&
			open.some((pull) => pull.number === record.number)
		)
			continue;
		const pull = await github
			.pullRequest(token, repository, record.number)
			.catch(() => undefined);
		if (pull?.state !== "closed") continue;
		// The newest deploy of it from its own source that ran: never one refused before building.
		const deployed = runs.find(
			(run) =>
				run.request.project === project &&
				run.request.action === "deploy" &&
				run.request.target.kind === "preview" &&
				run.request.target.name === record.name &&
				run.request.target.environment === record.environment &&
				!failedBeforeBuild(run) &&
				sameSource(requestSource(run.request), known.source),
		);
		const removal = deployed && (await removalOf(runs, project, record));
		if (deployed && removal) await submit(...closedRun(removal, deployed.id));
	}
}

/** What one cleanup pass did: removals queued, and what blocks a preview, each said once. */
export type Cleanup = {
	readonly queued: number;
	readonly blocked: readonly string[];
};

/**
 * All expiry cleanup, automatic or requested, uses the same frozen
 * per-preview inputs (`removalOf`): the newest run of the preview on its
 * recorded base, or where none is on record, inputs rebuilt only when that
 * is safe. A preview with neither is reported blocked, never skipped
 * silently, as is one whose record disagrees with its instances about its
 * base.
 */
export async function cleanupPreviews(project: string): Promise<Cleanup> {
	const runs = (await listRuns()).filter((r) => r.request.project === project);
	const instances = await hostPort.records.listResources(project);
	let queued = 0;
	const blocked: string[] = [];
	for (const preview of await hostPort.records.listPreviews(project)) {
		blocked.push(...(await previewProblems(runs, project, preview, instances)));
		// An active redeploy will renew this preview's expiry. Do not queue an old
		// expiry behind it and accidentally remove the freshly deployed result.
		// A cleanup already queued by PR closure also handles expiry.
		if (
			runs.some(
				(r) =>
					r.request.action === "deploy" &&
					(r.status === "queued" || r.status === "running") &&
					r.request.target.kind === "preview" &&
					r.request.target.name === preview.name,
			)
		)
			continue;
		if (new Date(preview.expiresAt).getTime() > clock.now().getTime()) continue;
		const removal = await removalOf(runs, project, preview);
		if (removal) {
			await submit(...expiredRun(removal, preview.expiresAt));
			queued++;
		}
	}
	return { queued, blocked };
}
