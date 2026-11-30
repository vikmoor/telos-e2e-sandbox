import { CONSOLE_RECORDS_PROJECT, CONSOLE_STORES } from "./console.ts";
import type { Host } from "./host.ts";
import { isForgetting, readProjects } from "./projects.ts";
import type { TakeOver } from "./resource-claims.ts";
import type {
	DatabaseAccess,
	ResourceInstanceRef,
	ResourceKind,
} from "./resources.ts";
import { isTarget, type Target, targetStage } from "./targets.ts";

/**
 * The secret stage, under a project, holding input a queued resource job
 * needs and its record must not (an external database's URL), keyed by job
 * id. Reserved: no environment name starts with `_`.
 */
export const SEALED_JOB_INPUT_STAGE = "_resource-job-inputs";

/** A database's access sealed for a job, with when, so one left behind by a request that never queued its job can be told apart. */
type SealedJobInput = DatabaseAccess & { readonly sealedAt: string };

export async function sealJobInput(
	host: Host,
	project: string,
	job: string,
	access: DatabaseAccess,
	now: Date = new Date(),
): Promise<void> {
	const sealed: SealedJobInput = { ...access, sealedAt: now.toISOString() };
	await host.secrets.set(
		project,
		SEALED_JOB_INPUT_STAGE,
		job,
		JSON.stringify(sealed),
	);
}

/** A job's sealed access, with when it was sealed, or undefined when it is gone. */
export async function readJobInput(
	host: Host,
	project: string,
	job: string,
): Promise<
	{ readonly access: DatabaseAccess; readonly sealedAt?: string } | undefined
> {
	const raw = await host.secrets.get(project, SEALED_JOB_INPUT_STAGE, job);
	if (!raw) return undefined;
	const parsed = JSON.parse(raw) as Partial<SealedJobInput>;
	if (typeof parsed.url !== "string") return undefined;
	return {
		access: {
			url: parsed.url,
			...(typeof parsed.directUrl === "string"
				? { directUrl: parsed.directUrl }
				: {}),
		},
		...(typeof parsed.sealedAt === "string"
			? { sealedAt: parsed.sealedAt }
			: {}),
	};
}

export async function removeJobInput(
	host: Host,
	project: string,
	job: string,
): Promise<void> {
	await host.secrets.unset(project, SEALED_JOB_INPUT_STAGE, job);
}

/** Where the console keeps its queues. Only the console writes them; others read them to keep out of their way. */
export const CONSOLE_QUEUES = {
	project: CONSOLE_RECORDS_PROJECT,
	stage: CONSOLE_STORES.runs.stage,
	/** Resource jobs: creating, deleting, recording, and forgetting instances. */
	resourceJobs: CONSOLE_STORES.resourceJobs.name,
	/** Deploy runs. */
	runs: CONSOLE_STORES.runs.name,
} as const;

/**
 * What a console resource job run as a build is given beside its command:
 * the instance and owner the console resolved when the job was requested.
 * The worker works on exactly this owner, checked against the records
 * (`confirmResourceOwner`), and never classifies the stage name again.
 */
export type ConsoleResourceJob = {
	/** The job's id: what its claim on the instance is made with. */
	readonly job: string;
	readonly project: string;
	readonly action: "create" | "destroy";
	readonly kind: ResourceKind;
	readonly name: string;
	readonly owner: Target;
};

/** The environment variable a console resource job's build reads its `ConsoleResourceJob` from, as JSON. */
export const RESOURCE_JOB_ENV = "TELOS_RESOURCE_JOB";

/**
 * Why work on an instance from the CLI would race the console now: the
 * project being forgotten, a resource job in flight on the same instance,
 * or a deploy of the project running. A check, not an admission: the
 * console checks again when its own work runs.
 */
export async function consoleWorkProblem(
	host: Pick<Host, "secrets">,
	project: string,
	ref: ResourceInstanceRef,
): Promise<string | undefined> {
	if (await consoleForgetting(host, project))
		return `The console is removing ${project}; nothing new can be started for it. Wait for the removal to finish (telos resource works on the project again once it is gone), or stop it in the console.`;
	const queues = await readConsoleQueues(host);
	const job = queues.jobs.find(
		(entry) =>
			active(entry.status) &&
			entry.project === project &&
			entry.owner.name === targetStage(ref.owner) &&
			entry.kind === ref.kind &&
			entry.name === ref.name,
	);
	if (job)
		return `The console has ${job.action} queued or running on ${ref.kind} ${ref.name} in ${targetStage(ref.owner)}. Wait for it to finish, or do this in the console.`;
	if (deploying(queues, project))
		return `A deploy of ${project} is running in the console, and it may be reading this database's connection. Wait for it to finish.`;
	return undefined;
}

/** Whether the console's project index has `project` being forgotten (`ProjectLifecycle`). */
async function consoleForgetting(
	host: Pick<Host, "secrets">,
	project: string,
): Promise<boolean> {
	return isForgetting(
		(await readProjects(host)).find((record) => record.name === project),
	);
}

/** Whether a stored execution status is in flight. */
const active = (status: string) => status === "queued" || status === "running";

/** A resource job as the console's queue stores it: only what is read outside the console. */
export type QueuedJob = {
	readonly id: string;
	readonly project: string;
	readonly owner: Target;
	readonly kind: string;
	readonly name: string;
	readonly action: string;
	readonly status: string;
	/** Where a `create` makes the instance. */
	readonly provider?: unknown;
};

/** A deploy run as the console's queue stores it: only what is read outside the console. */
export type QueuedRun = {
	readonly status: string;
	readonly request: {
		readonly project: string;
		readonly target: Target;
		/** The settings document the run was frozen with. */
		readonly config: unknown;
	};
};

/** The console's queues, as read outside the console (`readConsoleQueues`). */
export type ConsoleQueues = {
	readonly jobs: readonly QueuedJob[];
	readonly runs: readonly QueuedRun[];
};

const isQueuedJob = (value: unknown): value is QueuedJob => {
	const job = (value ?? {}) as Partial<Record<string, unknown>>;
	return (
		typeof job.id === "string" &&
		typeof job.project === "string" &&
		isTarget(job.owner) &&
		typeof job.kind === "string" &&
		typeof job.name === "string" &&
		typeof job.action === "string" &&
		typeof job.status === "string"
	);
};

const isQueuedRun = (value: unknown): value is QueuedRun => {
	const run = (value ?? {}) as Partial<Record<string, unknown>>;
	const request = (run.request ?? {}) as Partial<Record<string, unknown>>;
	return (
		typeof run.status === "string" &&
		typeof request.project === "string" &&
		isTarget(request.target)
	);
};

/**
 * The console's queues as stored, read through only what is read outside
 * the console: the one such reader. Only the console writes them, in one
 * shape; anything else is refused.
 */
export async function readConsoleQueues(
	host: Pick<Host, "secrets">,
): Promise<ConsoleQueues> {
	const read = async <T>(
		name: string,
		is: (value: unknown) => value is T,
	): Promise<readonly T[]> => {
		const raw = await host.secrets.get(
			CONSOLE_QUEUES.project,
			CONSOLE_QUEUES.stage,
			name,
		);
		const parsed: unknown = raw ? JSON.parse(raw) : [];
		if (!Array.isArray(parsed) || !parsed.every(is))
			throw new Error(
				`The console's stored ${name} cannot be read: they are not in the shape this Telos reads. Upgrade Telos to the console's version.`,
			);
		return parsed;
	};
	const [jobs, runs] = await Promise.all([
		read(CONSOLE_QUEUES.resourceJobs, isQueuedJob),
		read(CONSOLE_QUEUES.runs, isQueuedRun),
	]);
	return { jobs, runs };
}

/** Whether a deploy of `project` is running in the console. */
const deploying = (queues: ConsoleQueues, project: string) =>
	queues.runs.some(
		(run) => run.request.project === project && run.status === "running",
	);

/**
 * What a console resource job may take over, as the queues tell: a job's
 * claim once that job is not in flight, a deploy's once no deploy of the
 * project runs. Never a CLI claim, which the queues cannot see.
 */
export function consoleJobTakeOver(
	host: Pick<Host, "secrets">,
	project: string,
): TakeOver {
	return {
		how: "A console job takes over only work the console's queues show has stopped: wait for it to finish, or, if it was started by hand and has stopped, take it over with telos resource ... --take-over.",
		allows: async (held) => {
			const queues = await readConsoleQueues(host);
			if (held.by === "job")
				return !queues.jobs.some(
					(job) => job.id === held.id && active(job.status),
				);
			if (held.by === "deploy") return !deploying(queues, project);
			return false;
		},
	};
}
