import { createHash, randomBytes } from "node:crypto";
import type { ApplicationCatalog } from "@telos/compiler";
import { clock } from "telos/clock";
import {
	CONSOLE_RECORDS_PROJECT,
	CONSOLE_STORES,
	REQUIREMENTS_STAGE,
	type Target,
	targetEnvironment,
	WORKER_PROTOCOL,
} from "telos/platform";
import { startBuild, trackBuild } from "~registry/domain/builds.ts";
import {
	answered,
	begin,
	decodeExecution,
	type Execution,
	endByOperator,
	failed,
	isActive,
	operatorEnd,
	presentExecution,
	type Running,
	requestStart,
	searched,
	storedFields,
	succeeded,
	unreadableRecord,
	unrecordedStart,
} from "~registry/domain/execution.ts";
import { github } from "~registry/ports/github/github.port.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import { readDocument } from "../config/documents.ts";
import { documentRevision } from "../config/settings.ts";
import { appToken } from "../deploys/reporting.ts";
import { project } from "../projects/projects.ts";

export type Source = {
	project: string;
	repository: string;
	directory: string;
	sha: string;
};
/** Reading one commit's requirements: a worker job keyed by its exact source. */
export type Inspection = {
	readonly id: string;
	/** A new attempt gets a new id, so a retried build is a new build. */
	readonly attempt: string;
	readonly source: Source;
	readonly createdAt: string;
	/**
	 * While it has asked for no build: when the first of its attempts to
	 * start failed before the executor was asked (no GitHub token, or the
	 * commit's archive could not be had). It fails once that has gone on
	 * for `INSPECTION_START_BOUND_MINUTES`.
	 */
	readonly startFailingSince?: string;
} & Execution;
/** A stored inspection, which is in its one current shape, or rejected (`unreadableRecord`). */
function decodeInspection(stored: unknown, where: string): Inspection {
	const fields = storedFields(stored);
	const source = storedFields(fields?.source);
	if (
		!fields ||
		typeof fields.id !== "string" ||
		typeof fields.attempt !== "string" ||
		typeof fields.createdAt !== "string"
	)
		throw unreadableRecord(where, "its id, attempt, or creation");
	if (
		!source ||
		!["project", "repository", "directory", "sha"].every(
			(field) => typeof source[field] === "string",
		)
	)
		throw unreadableRecord(where, "its source");
	if (
		fields.startFailingSince !== undefined &&
		typeof fields.startFailingSince !== "string"
	)
		throw unreadableRecord(where, "startFailingSince");
	return {
		id: fields.id,
		attempt: fields.attempt,
		source: {
			project: source.project as string,
			repository: source.repository as string,
			directory: source.directory as string,
			sha: source.sha as string,
		},
		createdAt: fields.createdAt,
		...(fields.startFailingSince !== undefined
			? { startFailingSince: fields.startFailingSince }
			: {}),
		...decodeExecution(fields, where),
	};
}
const parseInspection = (raw: string | undefined) =>
	raw ? decodeInspection(JSON.parse(raw), "A stored inspection") : undefined;
/** An inspection as the browser sees it: flat, with `error` also saying why a start is being recovered. */
export function presentInspection(inspection: Inspection) {
	return {
		id: inspection.id,
		attempt: inspection.attempt,
		source: inspection.source,
		createdAt: inspection.createdAt,
		...presentExecution(inspection),
		/** What an operator may do to end it now (`operatorEnd`), if anything. */
		...(operatorEnd(inspection) ? { endable: operatorEnd(inspection) } : {}),
	};
}
/** An inspection with a new execution state. */
const withState = (job: Inspection, state: Execution): Inspection => ({
	id: job.id,
	attempt: job.attempt,
	source: job.source,
	createdAt: job.createdAt,
	...state,
});
/**
 * What a worker records for one commit (`catalog --record`): the
 * requirements it read, and the worker protocol its Telos speaks
 * (`WORKER_PROTOCOL`; absent when it speaks none).
 */
type RecordedRequirements = {
	readonly sha: string;
	readonly catalog: ApplicationCatalog;
	readonly protocol?: number;
};
/** What an inspection recorded, under the project. */
async function readRecorded(
	project: string,
	id: string,
): Promise<RecordedRequirements | undefined> {
	const raw = await hostPort.secrets.get(project, REQUIREMENTS_STAGE, id);
	return raw ? (JSON.parse(raw) as RecordedRequirements) : undefined;
}
const APP = CONSOLE_RECORDS_PROJECT;
const INSPECTIONS = CONSOLE_STORES.inspections.stage;
const idOf = (source: Source) =>
	createHash("sha256")
		.update(
			JSON.stringify({
				project: source.project,
				repository: source.repository,
				directory: source.directory,
				sha: source.sha,
			}),
		)
		.digest("hex");
/**
 * Remove what was read of `project`'s commits: every finished inspection
 * of it, then its recorded requirements, so a project made again under
 * the name reads its commits afresh. Entries go first: cut short between
 * the two, what is left is a record no inspection names, never a
 * succeeded inspection without its record. What forgetting the project
 * removes (`forgetProject`); an inspection in flight blocks forgetting.
 */
export async function forgetInspections(project: string): Promise<void> {
	for (const id of await hostPort.secrets.list(APP, INSPECTIONS)) {
		const inspection = parseInspection(
			await hostPort.secrets.get(APP, INSPECTIONS, id),
		);
		if (
			inspection?.source.project === project &&
			inspection.status !== "queued" &&
			inspection.status !== "running"
		)
			await hostPort.secrets.unset(APP, INSPECTIONS, id);
	}
	for (const id of await hostPort.secrets.list(project, REQUIREMENTS_STAGE))
		await hostPort.secrets.unset(project, REQUIREMENTS_STAGE, id);
}

export async function readInspection(
	source: Source,
): Promise<Inspection | undefined> {
	return parseInspection(
		await hostPort.secrets.get(APP, INSPECTIONS, idOf(source)),
	);
}
/**
 * The inspection of `source`'s commit, queued when there is none. With
 * `retry`, one that failed, or that succeeded but whose recorded
 * requirements cannot be read (`recordedFor`), is replaced by a new
 * attempt: anything else is returned as it is.
 */
export async function requestInspection(
	source: Source,
	retry = false,
): Promise<Inspection> {
	const id = idOf(source);
	const old = await hostPort.secrets.get(APP, INSPECTIONS, id);
	const current = parseInspection(old);
	if (
		current &&
		!(
			retry &&
			(current.status === "failed" ||
				(current.status === "succeeded" && !(await recordedFor(current))))
		)
	)
		return current;
	const next: Inspection = {
		id,
		attempt: randomBytes(8).toString("hex"),
		source,
		status: "queued",
		createdAt: clock.iso(),
	};
	if (
		!(await hostPort.secrets.compareAndSet(
			APP,
			INSPECTIONS,
			id,
			old,
			JSON.stringify(next),
		))
	)
		return (await readInspection(source)) ?? next;
	return next;
}
/**
 * The requirements the worker recorded for `source`'s commit, undefined
 * until its inspection has succeeded. Every console deploy reads them
 * before its build starts. Refused (thrown) when the commit's Telos does
 * not speak this console's worker protocol (`WORKER_PROTOCOL`): it is too
 * old to deploy or remove from here.
 */
export async function inspectionCatalog(
	source: Source,
): Promise<ApplicationCatalog | undefined> {
	const inspection = await readInspection(source);
	if (inspection?.status !== "succeeded") return undefined;
	const result = await recordedFor(inspection);
	if (result && result.protocol !== WORKER_PROTOCOL)
		throw new Error(
			`The Telos version that ${source.repository} pins at ${source.sha} is too old for this console: upgrade the repository's telos dependency and deploy again.`,
		);
	return result?.catalog;
}
/** What `inspection` recorded, when it is on record and is of its exact commit and project. */
async function recordedFor(
	inspection: Inspection,
): Promise<RecordedRequirements | undefined> {
	const result = await readRecorded(inspection.source.project, inspection.id);
	return result?.sha === inspection.source.sha &&
		result.catalog.application === inspection.source.project
		? result
		: undefined;
}
/** The exact source a target deploys: a preview's recorded commit, else the head of its environment's branch. */
export async function environmentSource(
	name: string,
	target: Target,
	branchOverride?: string,
): Promise<Source | undefined> {
	const found = await project(name);
	if (!found?.repository) return undefined;
	const preview =
		target.kind === "preview"
			? await hostPort.records.getPreview(name, target.name)
			: undefined;
	const token = await appToken();
	const { environments } = await readDocument(name);
	const branch =
		branchOverride ?? environments[targetEnvironment(target)]?.branch;
	const sha =
		preview?.sha ??
		(token && branch
			? await github.branchHead(token, found.repository, branch)
			: undefined);
	return sha
		? {
				project: name,
				repository: found.repository,
				directory: found.directory ?? ".",
				sha,
			}
		: undefined;
}

/** One project's inspections that are queued or running: work that will write under the project. */
export async function activeInspections(
	project: string,
): Promise<readonly Inspection[]> {
	const active: Inspection[] = [];
	for (const id of await hostPort.secrets.list(APP, INSPECTIONS)) {
		const job = parseInspection(
			await hostPort.secrets.get(APP, INSPECTIONS, id),
		);
		if (job && job.source.project === project && isActive(job))
			active.push(job);
	}
	return active;
}

/** The job an inspection's build runs as: its identity, by which its build is found. */
const jobOf = (job: Inspection) =>
	`inspect-${job.id.slice(0, 32)}-${job.attempt}`;

/**
 * How long an inspection that has asked for no build keeps trying to
 * start (`startFailingSince`) before it fails with the last error. Ten
 * passes of the worker: long enough to ride out a short GitHub outage,
 * short enough that a deploy waiting on it is not held for long.
 */
export const INSPECTION_START_BOUND_MINUTES = 10;

/**
 * Reading requirements compiles declarations but never runs infrastructure
 * deployment or migrations. Its build still writes under the project, and
 * a project is not forgotten while one is in flight, so its start follows
 * the rule every build's start follows (`startBuild`).
 *
 * Every write is a compare-and-set over what this pass read, so an
 * operator who ended it meanwhile (`failInspectionByOperator`) is never
 * overwritten.
 */
export async function refreshInspections(): Promise<void> {
	for (const id of await hostPort.secrets.list(APP, INSPECTIONS)) {
		const raw = await hostPort.secrets.get(APP, INSPECTIONS, id);
		const stored = parseInspection(raw);
		if (stored && isActive(stored)) await advanceInspection(id, raw, stored);
	}
}

/** Advance one queued or running inspection, read as `read`. */
async function advanceInspection(
	id: string,
	read: string | undefined,
	stored: Inspection,
): Promise<void> {
	let raw = read;
	let job = stored;
	/** Store `job` over what was read: false when it changed meanwhile, and this pass leaves it. */
	const write = async () => {
		const next = JSON.stringify(job);
		if (
			!(await hostPort.secrets.compareAndSet(APP, INSPECTIONS, id, raw, next))
		)
			return false;
		raw = next;
		return true;
	};
	if (job.status === "running" && job.buildId) {
		await trackBuild(job, {
			finished: async (build) => {
				const recorded = await recordedFor(job);
				job = withState(
					job,
					build.status === "succeeded" && recorded
						? succeeded(job, clock.iso())
						: failed(
								job,
								build.status === "failed"
									? build.error
									: "Reading requirements finished without a matching inventory.",
								clock.iso(),
							),
				);
				await write();
			},
			save: (change) => {
				job = change(job);
				return write();
			},
		});
		return;
	}
	let running: Running = job.status === "running" ? job : begin(clock.iso());
	const save = (state: Running) => {
		running = state;
		job = withState(job, running);
	};
	await startBuild(running, {
		find: {
			job: jobOf(job),
			project: job.source.project,
			since: job.createdAt,
		},
		searched: async (search) => {
			if (unrecordedStart(running)) save(searched(running, search));
			if (search.status !== "absent") await write();
			return true;
		},
		prepare: async () => {
			const token = await appToken();
			if (!token)
				throw new Error(
					"The workspace GitHub App is not installed, or gave no token.",
				);
			const config = { version: 5 as const, environments: {} };
			return {
				job: jobOf(job),
				project: job.source.project,
				sourceUrl: await github.archiveUrl(
					token,
					job.source.repository,
					job.source.sha,
				),
				directory: job.source.directory,
				command: "catalog --record",
				snapshot: {
					project: job.source.project,
					runId: job.id,
					sha: job.source.sha,
					config,
					configRevision: documentRevision(config),
				},
			};
		},
		requestStart: () => {
			save(requestStart(running, clock.iso()));
			return write();
		},
		failedBeforeAsking: async (message) => {
			if (unrecordedStart(running)) {
				// Asked for, now or on an earlier pass: no error here is evidence about its build.
				if (job !== stored) await write();
				return;
			}
			// Not asked for: tried again next pass, until the bound, then failed.
			const since = job.startFailingSince ?? clock.iso();
			if (
				clock.timestamp() - Date.parse(since) >=
				INSPECTION_START_BOUND_MINUTES * 60_000
			)
				job = withState(
					job,
					failed(
						running,
						`Could not start reading requirements for ${INSPECTION_START_BOUND_MINUTES} minutes: ${message}`,
						clock.iso(),
					),
				);
			else if (job.startFailingSince) {
				if (job === stored) return;
			} else job = { ...job, startFailingSince: since };
			await write();
		},
		answered: (answer) => {
			job = withState(job, answered(running, answer, clock.iso()));
			return write();
		},
	});
}

/**
 * An operator ends an inspection in flight (`endByOperator`); undefined
 * when neither act applies. A deploy waiting on it fails at its next start;
 * retrying the deploy reads the commit again.
 */
export async function failInspectionByOperator(
	project: string,
	id: string,
): Promise<
	| { readonly act: "cancelled" | "forced"; readonly inspection: Inspection }
	| undefined
> {
	for (let attempt = 0; attempt < 12; attempt++) {
		const raw = await hostPort.secrets.get(APP, INSPECTIONS, id);
		const current = parseInspection(raw);
		if (!current || current.source.project !== project) return undefined;
		const ended = endByOperator(current, clock.iso());
		if (!ended) return undefined;
		const next = withState(current, ended.state);
		if (
			await hostPort.secrets.compareAndSet(
				APP,
				INSPECTIONS,
				id,
				raw,
				JSON.stringify(next),
			)
		)
			return { act: ended.act, inspection: next };
	}
	throw new Error("Requirements reading is busy; try again");
}
