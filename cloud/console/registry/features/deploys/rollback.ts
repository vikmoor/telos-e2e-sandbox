import type { ApplicationCatalog } from "@telos/compiler";
import { clock } from "telos/clock";
import type { ConfigDocument, EnvironmentTarget } from "telos/platform";
import {
	CONSOLE_RECORDS_PROJECT,
	CONSOLE_STORES,
	sameSource,
} from "telos/platform";
import type { Receipt } from "~registry/domain/catalog.ts";
import { isActive, unreadableRecord } from "~registry/domain/execution.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import { deploymentSettingsRevision } from "../config/settings.ts";
import { admitWork } from "../projects/admission.ts";
import type { Run } from "./decode.ts";
import type { ArchivedDeploy } from "./history.ts";
import { type LiveDeploy, liveDeploy } from "./live.ts";
import { requestSource } from "./sources.ts";
import { listRuns } from "./store.ts";
import type { DeploySummary } from "./summary.ts";

/**
 * Rolling back makes an earlier successful deploy of an environment live
 * again, by running a new deploy with that deploy's commit and the settings
 * it was deployed with. Databases are not rolled back, secrets keep
 * today's values, and deploys on push stop until someone resumes them.
 *
 * Whether an environment is rolled back is derived, never recorded: it is
 * when its live deploy is a rollback that no one has resumed since. So a
 * rollback that is queued, running, or failed has not rolled anything
 * back. The one fact kept is which rollbacks someone resumed from, under
 * `rollbacks/<project>:<environment>`.
 */

const APP = CONSOLE_RECORDS_PROJECT;
const STAGE = CONSOLE_STORES.rollbacks.stage;

/** An environment whose live deploy is an unresumed rollback: deploys on push wait until it is resumed or deployed by hand. */
export type RolledBack = {
	/** The earlier deploy that was made live again. */
	readonly to: string;
	readonly sha: string;
	/** When the rollback finished, making it live. */
	readonly at: string;
};

/**
 * What is kept under an environment's rollback key: the rollback runs that
 * were live, queued, or running when deploys were last resumed (or
 * deployed by hand), each of which that ended.
 */
export type RollbackRecord = {
	readonly resumed: readonly string[];
	readonly at: string;
};

const key = (project: string, environment: string) =>
	`${project}:${environment}`;

/** Remove every rollback record of `project`: what forgetting the project removes (`forgetProject`). */
export async function forgetRollbacks(project: string): Promise<void> {
	for (const name of await hostPort.secrets.list(APP, STAGE))
		if (name.startsWith(`${project}:`))
			await hostPort.secrets.unset(APP, STAGE, name);
}

/** The environment's rollback record. Any other shape is refused. */
async function readRecord(
	project: string,
	environment: string,
): Promise<RollbackRecord | undefined> {
	const name = key(project, environment);
	const raw = await hostPort.secrets.get(APP, STAGE, name);
	if (!raw) return undefined;
	const record = JSON.parse(raw) as Partial<RollbackRecord>;
	if (
		!Array.isArray(record.resumed) ||
		!record.resumed.every((id) => typeof id === "string") ||
		typeof record.at !== "string"
	)
		throw unreadableRecord(
			`The rollback record ${name}`,
			"its resumed rollbacks",
		);
	return { resumed: record.resumed, at: record.at };
}

/**
 * Whether `live` is a rollback no one has resumed since, given the
 * record. The rollback is live only once it succeeded, so a rollback that
 * did not succeed never counts.
 */
export function rolledBack(
	live: LiveDeploy<unknown> | undefined,
	record: RollbackRecord | undefined,
): RolledBack | undefined {
	if (live?.kind !== "run" || live.run.status !== "succeeded") return undefined;
	const { request } = live.run;
	if (!request.rollback) return undefined;
	const resumed = record?.resumed.includes(live.run.id) ?? false;
	return resumed
		? undefined
		: {
				to: request.rollback.of,
				sha: request.source.sha,
				at: live.run.finishedAt,
			};
}

/** The project's runs on one environment that are rollbacks still queued or running. */
function pendingRollbacks(
	runs: readonly Run[],
	project: string,
	environment: string,
): readonly Run[] {
	return runs.filter(
		(run) =>
			isActive(run) &&
			run.request.project === project &&
			run.request.target.kind === "environment" &&
			run.request.target.name === environment &&
			!!run.request.rollback,
	);
}

/**
 * Where an environment stands with rollbacks: what is live, whether that
 * is an unresumed rollback, and any rollback queued or running. Deploys on
 * push wait while it is rolled back or a rollback is pending, so a push
 * does not race the rollback and put the newer commit straight back.
 */
export async function rollbackState(
	project: string,
	environment: EnvironmentTarget,
	known?: readonly Run[],
): Promise<{
	readonly live: LiveDeploy<Receipt> | undefined;
	readonly rolledBack: RolledBack | undefined;
	readonly pending: readonly Run[];
}> {
	const [runs, receipt, record] = await Promise.all([
		known ?? listRuns(),
		hostPort.records.getReceipt(project, environment.name) as Promise<
			Receipt | undefined
		>,
		readRecord(project, environment.name),
	]);
	const live = liveDeploy(runs, receipt, environment);
	return {
		live,
		rolledBack: rolledBack(live, record),
		pending: pendingRollbacks(runs, project, environment.name),
	};
}

/**
 * Moving forward again: a deploy by hand, or resuming, ends the rollback
 * that is live and any that is queued or running. A rollback requested
 * later pauses deploys on push again once it succeeds.
 */
export async function resumeRollbacks(
	project: string,
	environment: EnvironmentTarget,
): Promise<void> {
	// A project being forgotten records no rollback: its rollback records are being removed.
	await admitWork(project);
	const { live, pending } = await rollbackState(project, environment);
	const resumed = [
		...(live?.kind === "run" && live.run.request.rollback ? [live.run.id] : []),
		...pending.map((run) => run.id),
	];
	await hostPort.secrets.set(
		APP,
		STAGE,
		key(project, environment.name),
		JSON.stringify({ resumed, at: clock.iso() }),
	);
}

/** The successful deploys of one permanent environment that still hold their inputs, newest first. */
function deploysOf(
	runs: readonly Run[],
	project: string,
	environment: string,
): readonly Run[] {
	return runs.filter(
		(run) =>
			run.request.project === project &&
			run.request.target.kind === "environment" &&
			run.request.target.name === environment &&
			run.request.action === "deploy" &&
			run.status === "succeeded",
	);
}

/** Whether two deploys ran the same commit of the same source (repository and directory) with the same deployment settings: making either live is the same choice. */
export const same = (a: Run, b: Run) =>
	sameSource(requestSource(a.request), requestSource(b.request)) &&
	a.request.source.sha === b.request.source.sha &&
	a.request.settingsRevision === b.request.settingsRevision;

/** Why a deploy cannot be rolled back to, or undefined when it can. */
export function blocked(run: Run): string | undefined {
	// The shape the settings were frozen in says what the deploy managed, so it is read as stored.
	const { version } = run.request.config;
	if (typeof version !== "number" || version < 4)
		return "This deploy was made before databases became resources. Running it again would manage databases itself, so it cannot be rolled back to.";
	return undefined;
}

/**
 * Migrations applied to an environment's databases since an earlier
 * deploy of it, per database. They stay applied after a rollback: the
 * earlier code runs against the newer schema. Every successful deploy of
 * the environment after the earlier one counts, not only the live one (a
 * rollback in between declares less than what stays applied): what each
 * recorded as applied (`ReceiptDatabase.applied`), and what each declared
 * that the earlier one did not. Its runs, or the archived history of those
 * compacted away (`history`), say which deploys those are. Null when that
 * cannot be determined: the earlier deploy's catalog is not on record, or
 * a deploy since has no receipt on record.
 */
export async function migrationsSince(
	project: string,
	runs: readonly Run[],
	history: readonly ArchivedDeploy[],
	earlier: Run,
): Promise<
	| readonly { readonly database: string; readonly names: readonly string[] }[]
	| null
> {
	if (earlier.status !== "succeeded" || !earlier.receipt) return null;
	const environment = earlier.request.target.name;
	const index = runs.findIndex((run) => run.id === earlier.id);
	// Runs are newest first; those compacted away are known from history.
	const later: readonly (DeploySummary | undefined)[] = [
		...deploysOf(runs.slice(0, Math.max(index, 0)), project, environment).map(
			(run) => (run.status === "succeeded" ? run.receipt : undefined),
		),
		...history.flatMap((entry) =>
			entry.kind !== "reap" &&
			entry.project === project &&
			entry.target.kind === "environment" &&
			entry.target.name === environment &&
			entry.action === "deploy" &&
			entry.status === "succeeded" &&
			entry.createdAt >= earlier.createdAt &&
			entry.id !== earlier.id &&
			!runs.some((run) => run.id === entry.id)
				? [entry.receipt]
				: [],
		),
	];
	const catalog = (summary: DeploySummary) =>
		hostPort.records.getCatalog(project, summary.catalogFingerprint) as Promise<
			ApplicationCatalog | undefined
		>;
	const then = await catalog(earlier.receipt);
	if (!then || later.some((receipt) => !receipt)) return null;
	const had = (database: string) =>
		new Set(
			then.databases.find((other) => other.name === database)?.migrations ?? [],
		);
	const since = new Map<string, Set<string>>();
	const note = (database: string, names: readonly string[]) => {
		const known = had(database);
		const entry = since.get(database) ?? new Set<string>();
		for (const name of names) if (!known.has(name)) entry.add(name);
		since.set(database, entry);
	};
	for (const receipt of later) {
		if (!receipt) continue;
		for (const database of receipt.databases)
			note(database.name, database.applied);
		for (const database of (await catalog(receipt))?.databases ?? [])
			note(database.name, database.migrations);
	}
	return [...since]
		.map(([database, names]) => ({ database, names: [...names] }))
		.filter((entry) => entry.names.length > 0);
}

/**
 * Whether a deploy ran with settings for its environment other than the
 * ones saved now: the same comparison as `same`, of deployment-settings
 * revisions, so a document that was only upgraded or re-saved since does
 * not count as different.
 */
export function settingsDiffer(
	run: Run,
	saved: ConfigDocument | null | undefined,
): boolean {
	return (
		run.request.settingsRevision !==
		deploymentSettingsRevision(saved, run.request.target)
	);
}

/**
 * What is live, and the earlier deploys that differ from it. An earlier
 * deploy of the same source, commit, and settings as a newer candidate is
 * the same choice (`same`), so only the newest is offered. Nothing is offered when no
 * console deploy is live: when nothing is, there is nothing to go back
 * from (deploy instead), and a deploy made with the CLI has no settings
 * revision to tell which earlier deploys differ from it.
 */
export async function rollbackChoices(
	project: string,
	environment: EnvironmentTarget,
	known?: readonly Run[],
): Promise<{
	readonly live: Run | undefined;
	readonly candidates: readonly Run[];
}> {
	const runs = known ?? (await listRuns());
	const { live } = await rollbackState(project, environment, runs);
	if (live?.kind !== "run") return { live: undefined, candidates: [] };
	const candidates: Run[] = [];
	for (const run of deploysOf(runs, project, environment.name))
		if (!same(run, live.run) && !candidates.some((other) => same(other, run)))
			candidates.push(run);
	return { live: live.run, candidates };
}
