import {
	type PreviewRecord,
	previewRepairProblem,
	previewTarget,
	type ResourceRecord,
	removePreviewAdvice,
	type StoredConfigDocument,
	sameSource,
} from "telos/platform";
import { failedBeforeBuild } from "~registry/domain/execution.ts";
import { github } from "~registry/ports/github/github.port.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import { readDocument } from "../config/documents.ts";
import {
	currentDocument,
	deploymentSettingsRevision,
} from "../config/settings.ts";
import {
	appToken,
	frozenConfig,
	type PreviewRemoval,
	previewRemoval,
	type Run,
	sourceProblem,
} from "../deploys/runs.ts";
import {
	previewSource,
	projectSource,
	requestSource,
} from "../deploys/sources.ts";
import { project as projectRecord } from "../projects/projects.ts";

/**
 * The frozen inputs that remove a preview: those of the newest run of it on
 * its recorded base, a deploy or a removal, whatever became of it, from the
 * repository and directory the preview was made from (`previewSource`).
 * Run compaction keeps that run while the preview exists. A run that named
 * another base or source does not remove it, and neither does one that
 * changed nothing (`failedBeforeBuild`), so a deploy of another source
 * refused at a preview is never what it is removed with. A preview whose
 * source is unresolved is removed with its newest run that ran.
 */
export function removalInputs(
	runs: readonly Run[],
	project: string,
	record: PreviewRecord,
): PreviewRemoval | undefined {
	const known = previewSource(record);
	const run = runs.find(
		(run) =>
			run.request.project === project &&
			run.request.target.kind === "preview" &&
			run.request.target.name === record.name &&
			run.request.target.environment === record.environment &&
			!failedBeforeBuild(run) &&
			(known.kind === "unresolved" ||
				sameSource(requestSource(run.request), known.source)),
	);
	return run && previewRemoval(run.request);
}

/** Where the code a rebuilt removal runs lives: the project's repository. */
type Checkout = { readonly repository: string; readonly directory: string };

/** The settings a rebuilt removal is frozen with: a document holding its base, and the preview's settings revision under it. */
type RemovalSettings = {
	readonly config: StoredConfigDocument;
	readonly settingsRevision: string;
};

/**
 * The removal of `record` from `sha`, with `settings`: the one place a
 * removal is built from a preview's record rather than an earlier run.
 * Its origin is the record's, so a pull request's preview stays its pull
 * request's, and one made by hand is removed by hand.
 */
function removalFrom(
	project: string,
	record: PreviewRecord,
	checkout: Checkout,
	settings: RemovalSettings,
	sha: string,
): PreviewRemoval {
	const source = {
		...checkout,
		sha,
		...(record.branch ? { branch: record.branch } : {}),
	};
	const frozen = {
		project,
		config: settings.config,
		settingsRevision: settings.settingsRevision,
		action: "destroy" as const,
		target: previewTarget(record),
	};
	if (record.origin === "pr")
		return {
			...frozen,
			origin: "pr",
			source: { ...source, number: record.number },
		};
	return { ...frozen, origin: "manual", source };
}

/**
 * Where a rebuilt removal of `record` runs from: the source its record
 * keeps, so a preview made before its project was pointed elsewhere is
 * removed with its own; else the project's. Undefined when neither is on
 * record.
 */
async function checkoutOf(
	project: string,
	record: PreviewRecord,
): Promise<Checkout | undefined> {
	if (record.source) return record.source;
	const found = await projectRecord(project);
	return found?.repository
		? { repository: found.repository, directory: found.directory ?? "." }
		: undefined;
}

/**
 * A removal rebuilt from the preview's record, its project's record, and
 * the current settings, for a preview whose runs are no longer on record.
 * Only when that is provably what it was deployed with: its current receipt names the commit
 * and a deployment-settings revision equal to the one the current settings
 * give its base. A preview with no receipt (its first deploy failed) or
 * whose base's settings changed since is not rebuilt: its removal would run
 * with settings it was not made with. This is the rule for removals the
 * console makes on its own (a pull request's closing, expiry); an
 * operator's confirmed removal relaxes it (`operatorRemoval`).
 */
export async function rebuiltRemoval(
	project: string,
	record: PreviewRecord,
): Promise<PreviewRemoval | undefined> {
	const receipt = await hostPort.records.getReceipt(project, record.name);
	if (!receipt?.commit || !receipt.settingsRevision) return undefined;
	const checkout = await checkoutOf(project, record);
	const { config } = await readDocument(project);
	if (!checkout || !config) return undefined;
	const settingsRevision = deploymentSettingsRevision(
		config,
		previewTarget(record),
	);
	if (settingsRevision !== receipt.settingsRevision) return undefined;
	return removalFrom(
		project,
		record,
		checkout,
		{ config: structuredClone(config), settingsRevision },
		receipt.commit,
	);
}

/** The inputs that remove a preview: its retained ones, else ones rebuilt where that is safe, else none. */
export async function removalOf(
	runs: readonly Run[],
	project: string,
	record: PreviewRecord,
): Promise<PreviewRemoval | undefined> {
	return (
		removalInputs(runs, project, record) ??
		(await rebuiltRemoval(project, record))
	);
}

/**
 * What an operator's removal of a preview runs with when nothing proves
 * its inputs, from what is known now, or what is missing for one:
 *
 * - the project's repository, from its record;
 * - settings holding its base: the current ones when they configure its
 *   base, else the frozen settings of the newest run on record (of this
 *   preview on any base, or of its base) whose settings configure it;
 * - a commit to run the CLI from: the preview's recorded commit, else the
 *   head of its base's branch, read when the removal is queued.
 */
export type OperatorPlan =
	| {
			readonly checkout: Checkout;
			readonly settings: RemovalSettings;
			/** Which settings were taken: the current ones, or a run's frozen ones. */
			readonly from: "current" | { readonly run: string };
			readonly commit: { readonly sha: string } | { readonly branch: string };
	  }
	| { readonly missing: readonly string[] };

/** See `OperatorPlan`. */
export async function operatorPlan(
	runs: readonly Run[],
	project: string,
	record: PreviewRecord,
): Promise<OperatorPlan> {
	const base = record.environment;
	const target = previewTarget(record);
	const missing: string[] = [];
	const checkout = await checkoutOf(project, record);
	if (!checkout)
		missing.push(
			"the project's repository, which the removal runs from: set it in the project's Settings",
		);
	const { config } = await readDocument(project);
	let settings: RemovalSettings | undefined;
	let from: "current" | { readonly run: string } = "current";
	if (config?.environments[base]) {
		settings = {
			config: structuredClone(config),
			settingsRevision: deploymentSettingsRevision(config, target),
		};
	} else {
		// Runs are kept newest first.
		for (const run of runs) {
			const { project: owner, target: of } = run.request;
			if (owner !== project) continue;
			const related =
				of.kind === "preview" ? of.name === record.name : of.name === base;
			const frozen = related ? frozenConfig(run) : undefined;
			if (!frozen?.environments[base]) continue;
			settings = {
				config: run.request.config,
				settingsRevision: deploymentSettingsRevision(frozen, target),
			};
			from = { run: run.id };
			break;
		}
		if (!settings)
			missing.push(
				`the settings of environment ${base}, which say which provider the preview was made with: the project's settings no longer configure ${base}, and no deploy of ${base} or of ${record.name} is on record. Configure ${base} again in the project's settings, with the provider it had`,
			);
	}
	const branch = settings
		? currentDocument(settings.config)?.environments[base]?.branch
		: undefined;
	const commit = record.sha
		? { sha: record.sha }
		: branch
			? { branch }
			: undefined;
	if (!commit && settings)
		missing.push(
			`a commit to run the removal from: the preview's record names none, and environment ${base} follows no branch. Set a branch on ${base} in the project's settings`,
		);
	if (missing.length > 0 || !checkout || !settings || !commit)
		return { missing };
	return { checkout, settings, from, commit };
}

/** What an operator's removal is queued with, or why it cannot be. */
export type OperatorRemoval =
	| { readonly removal: PreviewRemoval }
	| { readonly problem: string };

/**
 * The inputs an operator's confirmed removal of a preview runs with: its
 * retained inputs, else ones rebuilt with proof (`removalOf`), else ones
 * built from what is known now (`operatorPlan`), since a person has
 * confirmed it. Refused, saying exactly what is missing, only when even
 * that is not enough. It is queued as made by hand (a `manual` trigger).
 */
export async function operatorRemoval(
	runs: readonly Run[],
	project: string,
	record: PreviewRecord,
): Promise<OperatorRemoval> {
	const proven = await removalOf(runs, project, record);
	if (proven) return { removal: proven };
	const plan = await operatorPlan(runs, project, record);
	if ("missing" in plan) return { problem: unremovableProblem(record, plan) };
	if ("sha" in plan.commit)
		return {
			removal: removalFrom(
				project,
				record,
				plan.checkout,
				plan.settings,
				plan.commit.sha,
			),
		};
	const { branch } = plan.commit;
	const token = await appToken();
	const sha = token
		? await github
				.branchHead(token, plan.checkout.repository, branch)
				.catch(() => undefined)
		: undefined;
	if (!sha)
		return {
			problem: `Preview ${record.name} of ${record.environment} cannot be removed yet: the removal runs from the head of branch ${branch}, and GitHub ${token ? `did not return it for ${plan.checkout.repository}` : "is not connected, so it cannot be read"}. Connect the GitHub App to ${plan.checkout.repository}, then remove it again.`,
		};
	return {
		removal: removalFrom(project, record, plan.checkout, plan.settings, sha),
	};
}

/**
 * Said of a preview the console does not remove on its own, but an
 * operator can: what its removal would run with (`plan`).
 */
export function missingRemovalProblem(
	record: PreviewRecord,
	plan: Exclude<OperatorPlan, { readonly missing: readonly string[] }>,
): string {
	const settings =
		plan.from === "current"
			? `${record.environment}'s current settings`
			: `${record.environment}'s settings as deploy ${plan.from.run} froze them`;
	const commit =
		"sha" in plan.commit
			? `commit ${plan.commit.sha}`
			: `the head of branch ${plan.commit.branch}`;
	return `Preview ${record.name} of ${record.environment} is not removed automatically (on its pull request's closing or expiry): no deploy of it is on record, and its receipt does not prove the settings it was deployed with. To remove it, ${removePreviewAdvice(record.name, "console")}; that removal runs with ${settings}, from ${commit}.`;
}

/** Said of a preview not even an operator's removal can remove: what is missing, and what to do about it. */
function unremovableProblem(
	record: PreviewRecord,
	plan: { readonly missing: readonly string[] },
): string {
	return `Preview ${record.name} of ${record.environment} cannot be removed: no deploy of it is on record, its receipt does not prove its settings, and the console is missing ${plan.missing.join("; and ")}. Then remove it on its page (Remove preview).`;
}

/**
 * What blocks a preview, shown on it and reported by the worker: a record
 * whose instances or shares disagree on its base (deploys are refused,
 * removal is allowed); a pull request's preview made from another source
 * than its project's now, or whose source nothing says (no pull request
 * deploys to it; it is removed on expiry, its own pull request's closing,
 * or by hand); and no inputs to remove it with: either an operator's
 * removal is needed, or what even that is missing.
 */
export async function previewProblems(
	runs: readonly Run[],
	project: string,
	record: PreviewRecord,
	instances: readonly ResourceRecord[],
): Promise<string[]> {
	const repair = previewRepairProblem(record, instances);
	const found =
		record.origin === "pr" ? await projectRecord(project) : undefined;
	const current = found && projectSource(found);
	const source =
		current && sourceProblem(record, previewSource(record), current);
	const removal = await removalOf(runs, project, record);
	const plan = removal ? undefined : await operatorPlan(runs, project, record);
	return [
		...(repair ? [repair] : []),
		...(source ? [source] : []),
		...(!plan
			? []
			: "missing" in plan
				? [unremovableProblem(record, plan)]
				: [missingRemovalProblem(record, plan)]),
	];
}
