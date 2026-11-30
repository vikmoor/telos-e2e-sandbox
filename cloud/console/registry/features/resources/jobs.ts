import { randomBytes } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { instanceDeletionProblems } from "@telos/control-plane/ownership";
import { clock } from "telos/clock";
import {
	adoptExternalResource,
	CONSOLE_QUEUES,
	CONSOLE_RECORDS_PROJECT,
	type DatabaseAccess,
	type EnvironmentTarget,
	externalDatabaseRef,
	externalRecord,
	filedAt,
	forgetExternalResource,
	isResourceKind,
	isTarget,
	type ProviderSpec,
	placedOn,
	placementOf,
	type ResourceInstanceRef,
	readJobInput,
	readProjects,
	removeJobInput,
	SEALED_JOB_INPUT_STAGE,
	sealJobInput,
	sweepAccessGenerations,
	targetStage,
} from "telos/platform";
import { startBuild, trackBuild } from "~registry/domain/builds.ts";
import {
	answered,
	begin,
	decodeExecution,
	type Execution,
	type ExecutionStatus,
	endByOperator,
	failed,
	isActive,
	OPERATOR_RELEASE,
	operatorEnd,
	type Running,
	requestStart,
	searched,
	startFailed,
	storedFields,
	succeeded,
	unreadableRecord,
	unrecordedStart,
} from "~registry/domain/execution.ts";
import { executor } from "~registry/ports/executor/executor.port.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import { listRuns } from "../deploys/store.ts";
import { admitWork } from "../projects/admission.ts";
import { projectInventory } from "../projects/ownership.ts";

/**
 * Work on one resource instance. Telos's own instances are created in a
 * provider account or removed (`create`, `destroy`); such a job belongs to
 * no commit, so the worker runs it as a build from Telos's own source
 * rather than from the project's repository, and a project with no
 * repository can still own resources. An external database is recorded,
 * given a new connection URL, or forgotten (`adopt`, `replace`, `forget`);
 * nothing is built, so the worker does that itself. Either way one instance
 * has at most one job in flight, and no job runs while a deploy of its
 * project does.
 */
export type ResourceAction = ResourceWork["action"];
export type ResourceJobStatus = ExecutionStatus;

/** Which instance a job works on: the instance, and the project it is kept in. */
export type ProjectInstance = {
	readonly project: string;
} & ResourceInstanceRef;

/** Work on an instance Telos creates: create it where `provider` says, or remove one, which its record locates. Run as a build. */
export type ManagedWork =
	| {
			readonly action: "create";
			/** Where the instance lives: a new one's choice, or a retried one's record. */
			readonly provider: ProviderSpec;
	  }
	| { readonly action: "destroy" };

/**
 * Work on an external database, which Telos records and never creates.
 * `adopt` records one for the first time and `replace` gives one already
 * recorded a new connection URL; each names its sealed `input` (the URL,
 * kept under `SEALED_JOB_INPUT_STAGE` by the job's id until the job
 * finishes), never the URL. `forget` removes the record and its access and
 * leaves the database alone. Run by the worker itself. Only an
 * environment holds one (`ResourceJobInput`).
 */
export type ExternalWork =
	| {
			readonly action: "adopt" | "replace";
			/** The name of the sealed connection URL under `SEALED_JOB_INPUT_STAGE` of the job's project: the job's id. */
			readonly input: string;
	  }
	| { readonly action: "forget" };

export type ResourceWork = ManagedWork | ExternalWork;

/**
 * What queues a job (`enqueueResourceJob`): the instance and its work.
 * Work on an external database is only ever an environment's, since only
 * an environment holds one.
 */
export type ResourceJobInput =
	| (ProjectInstance & ManagedWork)
	| (ProjectInstance & {
			readonly owner: EnvironmentTarget;
	  } & ExternalWork);

/** What every job has besides its instance and work: its id, and when it was queued. */
type JobFields = {
	readonly id: string;
	readonly createdAt: string;
};

/** A job: work to do on one instance, with its execution state. External work stays an environment's (`ResourceJobInput`). */
export type ResourceJob = ResourceJobInput & JobFields & Execution;

export function isExternalWork(work: ResourceWork): work is ExternalWork {
	return (
		work.action === "adopt" ||
		work.action === "replace" ||
		work.action === "forget"
	);
}

const STORE = {
	project: CONSOLE_QUEUES.project,
	stage: CONSOLE_QUEUES.stage,
	name: CONSOLE_QUEUES.resourceJobs,
} as const;

/** Finished jobs kept for the record; active ones are always kept. */
const KEPT = 100;

/** A job's instance, fields, and work alone, without its execution state. */
function jobOf(
	job: ResourceJobInput & JobFields,
): ResourceJobInput & JobFields {
	const fields = {
		id: job.id,
		project: job.project,
		kind: job.kind,
		name: job.name,
		createdAt: job.createdAt,
	};
	switch (job.action) {
		case "create":
			return {
				...fields,
				owner: job.owner,
				action: job.action,
				provider: job.provider,
			};
		case "destroy":
			return { ...fields, owner: job.owner, action: job.action };
		case "adopt":
		case "replace":
			return {
				...fields,
				owner: job.owner,
				action: job.action,
				input: job.input,
			};
		case "forget":
			return { ...fields, owner: job.owner, action: job.action };
	}
}

/** A stored job, which is in its one current shape, or rejected (`unreadableRecord`). */
function decodeJob(stored: unknown): ResourceJob {
	const where = "A stored resource job";
	const fields = storedFields(stored);
	if (
		!fields ||
		typeof fields.id !== "string" ||
		typeof fields.project !== "string" ||
		typeof fields.createdAt !== "string"
	)
		throw unreadableRecord(where, "its id, project, or creation");
	const { kind, name, owner, action } = fields;
	if (
		typeof kind !== "string" ||
		!isResourceKind(kind) ||
		typeof name !== "string" ||
		!isTarget(owner)
	)
		throw unreadableRecord(where, "the instance it works on");
	const instance = { project: fields.project, kind, name };
	// Work on an external database is only ever an environment's (`ResourceJobInput`).
	const environment = (): EnvironmentTarget => {
		if (owner.kind !== "environment")
			throw unreadableRecord(
				where,
				"an external database's work for a preview",
			);
		return owner;
	};
	let input: ResourceJobInput;
	switch (action) {
		case "create": {
			const provider = storedFields(fields.provider);
			if (!provider) throw unreadableRecord(where, "where it creates");
			input = {
				...instance,
				owner,
				action,
				provider: provider as ProviderSpec,
			};
			break;
		}
		case "destroy":
			input = { ...instance, owner, action };
			break;
		case "adopt":
		case "replace":
			if (typeof fields.input !== "string")
				throw unreadableRecord(where, "its sealed input");
			input = {
				...instance,
				owner: environment(),
				action,
				input: fields.input,
			};
			break;
		case "forget":
			input = { ...instance, owner: environment(), action };
			break;
		default:
			throw unreadableRecord(where, "its action");
	}
	return {
		...jobOf({ ...input, id: fields.id, createdAt: fields.createdAt }),
		...decodeExecution(fields, where),
	};
}

const parseJobs = (raw: string | undefined): ResourceJob[] => {
	const stored: unknown = JSON.parse(raw ?? "[]");
	if (!Array.isArray(stored))
		throw unreadableRecord("The stored resource jobs", "not a list");
	return stored.map(decodeJob);
};

export async function listResourceJobs(): Promise<readonly ResourceJob[]> {
	return parseJobs(
		await hostPort.secrets.get(STORE.project, STORE.stage, STORE.name),
	);
}

async function mutate(
	change: (jobs: readonly ResourceJob[]) => readonly ResourceJob[],
): Promise<readonly ResourceJob[]> {
	for (let attempt = 0; attempt < 12; attempt++) {
		const raw = await hostPort.secrets.get(
			STORE.project,
			STORE.stage,
			STORE.name,
		);
		const next = change(parseJobs(raw));
		const kept = next.filter((job, index) => index < KEPT || isActive(job));
		if (
			await hostPort.secrets.compareAndSet(
				STORE.project,
				STORE.stage,
				STORE.name,
				raw,
				JSON.stringify(kept),
			)
		)
			return kept;
	}
	throw new Error("Resource work is busy; try again");
}

/** Change one job's state. */
async function update(
	id: string,
	change: (job: ResourceJob) => ResourceJob,
): Promise<ResourceJob | undefined> {
	const jobs = await mutate((all) =>
		all.map((job) => (job.id === id ? change(job) : job)),
	);
	return jobs.find((job) => job.id === id);
}

/** A job's own fields and work, with a new execution state. */
const withState = (job: ResourceJob, state: Execution): ResourceJob => ({
	...jobOf(job),
	...state,
});

/** One instance's key, whichever job works on it. */
const instanceKey = (job: ResourceJob) =>
	`${job.project}\u0000${targetStage(job.owner)}\u0000${job.kind}\u0000${job.name}`;

/** Whether the instance a job works on has a record. */
const recorded = async (job: ResourceJob) =>
	!!(await hostPort.records.getResource(
		job.project,
		targetStage(job.owner),
		job.kind,
		job.name,
	));

/**
 * Whether a claimed delete has nothing to delete: its instance has no
 * record and the job never asked for its build. A create it was queued
 * behind may have ended with nothing made, or one it was queued as
 * waiting for may have ended before it was queued; either way `resource
 * destroy` would only fail on the missing record. A delete that asked for
 * its build is left to it: the build may have removed the record itself.
 */
const nothingToDelete = async (job: ResourceJob) =>
	job.action === "destroy" &&
	job.status === "running" &&
	!job.buildId &&
	!job.startRequestedAt &&
	!(await recorded(job));

/** End a claimed delete that has nothing to delete (`nothingToDelete`) as done. */
const deletedNothing = (job: ResourceJob) =>
	update(job.id, (current) =>
		current.status === "running" && !current.startRequestedAt
			? withState(current, succeeded(current, clock.iso()))
			: current,
	);

/** Whether a job works on the instance `key` names, in the same project. */
const worksOn = (job: ProjectInstance, key: ProjectInstance) =>
	job.project === key.project && filedAt(job, key);

/**
 * The newest job in flight for one instance, if any. An instance has one,
 * or two only while a delete waits behind its create (`enqueueResourceJob`
 * with `afterCreate`): then the delete, which says what is to become of it.
 */
export async function activeResourceJob(
	key: ProjectInstance,
): Promise<ResourceJob | undefined> {
	return activeJobIn(await listResourceJobs(), key);
}

/** `activeResourceJob`, of jobs already read. */
export const activeJobIn = (
	jobs: readonly ResourceJob[],
	key: ProjectInstance,
): ResourceJob | undefined => activeJobsIn(jobs, key)[0];

/** Every job in flight for one instance, of jobs already read, newest first: a delete waiting behind its create is two. */
export const activeJobsIn = (
	jobs: readonly ResourceJob[],
	key: ProjectInstance,
): readonly ResourceJob[] =>
	jobs.filter((job) => isActive(job) && worksOn(job, key));

/**
 * Queue work on an instance, managed or external. Refused (undefined) while
 * other work on the same instance is in flight: the check and the write are
 * one compare-and-set, so of two requests for one instance, whatever their
 * work, one wins. Refused with a conflict for a project being forgotten
 * (`admitWork`).
 */
export async function enqueueResourceJob(
	input: ResourceJobInput & {
		readonly id?: string;
		/**
		 * A delete asked for while the instance is being created: queued behind
		 * the create, which it waits for (claimed once no other job on the
		 * instance runs), rather than refused.
		 */
		readonly afterCreate?: boolean;
	},
): Promise<ResourceJob | undefined> {
	// No new work for a project being forgotten.
	await admitWork(input.project);
	const candidate: ResourceJob = {
		...jobOf({
			...input,
			id: input.id ?? randomBytes(16).toString("hex"),
			createdAt: clock.iso(),
		}),
		status: "queued",
	};
	const waitsBehind = (job: ResourceJob) =>
		input.afterCreate === true &&
		candidate.action === "destroy" &&
		job.action === "create";
	const jobs = await mutate((all) =>
		all.some(
			(job) => isActive(job) && worksOn(job, candidate) && !waitsBehind(job),
		)
			? all
			: [candidate, ...all],
	);
	return jobs.find((job) => job.id === candidate.id);
}

/**
 * Queue recording an external database (`adopt`) or replacing its
 * connection URL (`replace`). The URL is sealed first, under the job's
 * id, so the job never holds it; when the queue refuses the job, the sealed
 * input goes again. When whether the job was queued is unknown (the queue
 * write threw), the queue is read back: a job that was queued is returned
 * and runs; otherwise the error is thrown and the input is kept, never
 * removed while a job may need it (`sweepJobInputs` collects it).
 */
export async function enqueueExternalJob(
	input: ProjectInstance & {
		/** Only an environment holds an external database. */
		readonly owner: EnvironmentTarget;
		readonly action: "adopt" | "replace";
		readonly access: DatabaseAccess;
	},
): Promise<ResourceJob | undefined> {
	// Refused before anything is sealed for a project being forgotten.
	await admitWork(input.project);
	const id = randomBytes(16).toString("hex");
	await sealJobInput(
		hostPort,
		input.project,
		id,
		input.access,
		new Date(clock.iso()),
	);
	let job: ResourceJob | undefined;
	try {
		job = await enqueueResourceJob({
			project: input.project,
			owner: input.owner,
			kind: input.kind,
			name: input.name,
			action: input.action,
			input: id,
			id,
		});
	} catch (error) {
		// Unknown: the queue write may have committed. Queued, the job runs with its input; not
		// found, or not known, the input is kept, and swept once no job needs it (`sweepJobInputs`).
		const queued = await listResourceJobs().then(
			(jobs) => jobs.find((found) => found.id === id),
			() => undefined,
		);
		if (queued) return queued;
		throw error;
	}
	// Refused (other work on the instance is in flight): no job was queued, and its input goes.
	if (!job) await removeJobInput(hostPort, input.project, id);
	return job;
}

/**
 * Flags hold only names the API has already checked; nothing here is free
 * text. `--env` names the stage; whose instance it is goes beside the
 * command (`ConsoleResourceJob`), so the worker never resolves it again.
 */
export function commandForJob(job: ProjectInstance & ManagedWork): string {
	const target = `${job.kind} ${job.name} --env ${targetStage(job.owner)} --project ${job.project}`;
	if (job.action === "destroy") return `resource destroy ${target} --yes`;
	const placement = placementOf(job.provider);
	return [
		`resource create ${target}`,
		`--on ${placement.provider}`,
		...(placement.region ? [`--region ${placement.region}`] : []),
		...(placement.connection ? [`--connection ${placement.connection}`] : []),
	].join(" ");
}

/**
 * Whether work on an instance finishes well inside the light environment's
 * 15 minutes. A Neon database takes seconds. An RDS instance can take most
 * of that to create or delete, so it runs where there is no such ceiling.
 */
export function quickToProvision(spec: ProviderSpec | undefined): boolean {
	return placedOn(spec, "neon");
}

/** Start a managed job's build, or recover one whose start is uncertain (`startBuild`). */
async function start(job: ResourceJob & ManagedWork): Promise<void> {
	if (job.status !== "running") return;
	/** Change the job while it is running; the job as stored after. */
	const whileRunning = (change: (stored: ResourceJob & Running) => Execution) =>
		update(job.id, (stored) =>
			stored.status === "running" ? withState(stored, change(stored)) : stored,
		);
	await startBuild(job, {
		find: { job: job.id, project: job.project, since: job.startedAt },
		searched: async (search) =>
			(
				await update(job.id, (stored) =>
					unrecordedStart(stored)
						? withState(stored, searched(stored, search, OPERATOR_RELEASE))
						: stored,
				)
			)?.status === "running",
		prepare: async () => {
			const tools = executor.toolsSource();
			// Where the instance lives decides how long the work may take: a delete takes it from the record.
			const spec =
				job.action === "create"
					? job.provider
					: (
							await hostPort.records.getResource(
								job.project,
								targetStage(job.owner),
								job.kind,
								job.name,
							)
						)?.provider;
			return {
				job: job.id,
				project: job.project,
				sourceUrl: tools.sourceUrl,
				directory: tools.directory,
				command: commandForJob(job),
				// The owner as the console resolved it: the worker never resolves the stage again.
				resourceJob: {
					job: job.id,
					project: job.project,
					action: job.action,
					kind: job.kind,
					name: job.name,
					owner: job.owner,
				},
				light: quickToProvision(spec),
			};
		},
		requestStart: async () => {
			const asking = await whileRunning((stored) =>
				requestStart(stored, clock.iso()),
			);
			return asking !== undefined && unrecordedStart(asking);
		},
		failedBeforeAsking: (message) =>
			whileRunning((stored) => startFailed(stored, message, clock.iso())),
		answered: (answer) =>
			whileRunning((stored) => answered(stored, answer, clock.iso())),
	});
}

/**
 * Whether a job ended having done nothing: it failed (cancelled, say)
 * before asking for any build, or, for work on an external database,
 * before the worker took it up. Its instance is as it was before.
 */
export function didNothing(job: ResourceJob): boolean {
	return (
		job.status === "failed" &&
		!job.buildId &&
		!job.startRequestedAt &&
		!(isExternalWork(job) && job.startedAt)
	);
}

/** What an operator may do to end a job now (`failResourceJobByOperator`), if anything. */
export function jobEndable(job: ResourceJob): "cancel" | "force" | undefined {
	if (isExternalWork(job) && job.status !== "queued") return undefined;
	return operatorEnd(job);
}

/**
 * An operator ends a resource job in flight (`endByOperator`); undefined
 * when neither act applies. Work on an external database is done by the
 * worker itself within a pass, so only a queued one is cancelled.
 *
 * A forced job needs nothing else: its claim on the instance's record is
 * that of a job no longer in flight, which the next job on the instance
 * takes over (`consoleJobTakeOver`). Until then the record still says the
 * instance is being created or removed, which may be true; the failure
 * says so.
 */
export async function failResourceJobByOperator(
	project: string,
	id: string,
): Promise<
	| { readonly act: "cancelled" | "forced"; readonly job: ResourceJob }
	| undefined
> {
	const at = clock.iso();
	let act: "cancelled" | "forced" | undefined;
	const after = await update(id, (current) => {
		// Reset on each application: a retried compare-and-set applies this again.
		act = undefined;
		if (current.project !== project) return current;
		if (!jobEndable(current)) return current;
		const ended = endByOperator(current, at);
		if (!ended) return current;
		act = ended.act;
		return withState(
			current,
			ended.act === "forced"
				? {
						...ended.state,
						error: `${ended.state.error} The ${current.kind} ${current.name} record may still say it is being ${current.action === "create" ? "created" : "removed"} under this job's claim: the next job on it takes that over, as telos resource ${current.action} ... --take-over does by hand.`,
					}
				: ended.state,
		);
	});
	return act && after?.status === "failed" ? { act, job: after } : undefined;
}

/**
 * Projects with resource work that deploys of the same project wait for:
 * any job running, and a queued job that makes an instance (creates one,
 * or records an external one). A queued one counts because the worker
 * claims runs before resource jobs in a pass, so a deploy queued beside a
 * job not yet claimed would otherwise start first and fail on the instance
 * the job is about to make (readiness tells a person a deploy waits for
 * it). A queued job is claimed whenever no deploy of its project runs, so
 * the wait always ends. Work that removes or changes an instance waits for
 * a deploy queued before it, as it always has.
 */
export async function projectsWithActiveResourceJobs(): Promise<
	ReadonlySet<string>
> {
	return new Set(
		(await listResourceJobs()).filter(holdsDeploys).map((job) => job.project),
	);
}

/**
 * Whether a job holds every deploy of its project until it ends: one
 * running, or a queued one that makes an instance (see
 * `projectsWithActiveResourceJobs`, the worker's rule, and `waitingFor`).
 */
export const holdsDeploys = (job: ResourceJob): boolean =>
	job.status === "running" ||
	(job.status === "queued" &&
		(job.action === "create" || job.action === "adopt"));

/**
 * Whether queued or running work on the instance `key` names will make it
 * (create one Telos makes, or record an external one): what a deploy queued
 * now waits for rather than fails on.
 */
export function beingMade(
	key: ProjectInstance,
	jobs: readonly ResourceJob[],
): boolean {
	const job = activeJobIn(jobs, key);
	return job?.action === "create" || job?.action === "adopt";
}

/** Whether queued or running work on the instance `key` names will remove it (delete or forget it). */
export function beingRemoved(
	key: ProjectInstance,
	jobs: readonly ResourceJob[],
): boolean {
	const job = activeJobIn(jobs, key);
	return job?.action === "destroy" || job?.action === "forget";
}

/** The newest job on the instance `key` names, whatever its state, of `jobs` (stored newest first). */
export function latestResourceJob(
	key: ProjectInstance,
	jobs: readonly ResourceJob[],
): ResourceJob | undefined {
	return jobs.find((job) => worksOn(job, key));
}

/**
 * Do one claimed job's work on an external database, here in the worker:
 * nothing is built, and it takes a moment. The job is running, so a deploy
 * of its project waits for it, and the worker only claims it while none
 * runs. What the request checked is checked again on the record as it is
 * now: `adoptExternalResource` and `forgetExternalResource` check the
 * name, the owner, and that the instance is (or is to be) an external
 * one; forgetting also asks `instanceDeletionProblems`, so a consumer that
 * appeared since the request refuses it. The sealed input goes when the job
 * finishes either way. A job found running when a pass begins was cut
 * short; it runs again from the same sealed input, and recording it again
 * is then expected to find its own earlier record.
 */
async function runExternal(
	job: ResourceJob & ExternalWork & Running,
	again: boolean,
): Promise<void> {
	const ref: ResourceInstanceRef = {
		kind: job.kind,
		name: job.name,
		owner: job.owner,
	};
	// The exclusion the claim gave it, read again: a deploy started since puts it back in the queue.
	if (
		(await listRuns()).some(
			(run) => run.status === "running" && run.request.project === job.project,
		)
	) {
		await update(job.id, (current) =>
			current.status === "running"
				? withState(current, { status: "queued" })
				: current,
		);
		return;
	}
	let outcome: Execution;
	try {
		if (job.action === "forget") {
			const inventory = await projectInventory(job.project);
			const problems = await instanceDeletionProblems(
				hostPort,
				job.project,
				ref,
				{
					receipts: inventory.receipts,
					footprints: inventory.footprints,
				},
			);
			if (problems.length > 0) throw new Error(problems.join("\n"));
			await forgetExternalResource(
				hostPort,
				job.project,
				await externalRecord(hostPort, job.project, ref),
			);
		} else {
			const input = await readJobInput(hostPort, job.project, job.input);
			if (!input)
				throw new Error(
					"The connection URL entered for this is no longer held. Enter it again.",
				);
			await adoptExternalResource(
				hostPort,
				job.project,
				// Only an environment's: a preview's is refused by `externalOwnerProblem`, as the request was.
				{ ...externalDatabaseRef(ref), access: input.access },
				new Date(clock.iso()),
				job.action === "replace" ? "existing" : again ? "either" : "new",
			);
		}
		outcome = succeeded(job, clock.iso());
	} catch (error) {
		outcome = failed(job, (error as Error).message, clock.iso());
	}
	await update(job.id, (current) =>
		current.status === "running" ? withState(current, outcome) : current,
	);
	if (job.action !== "forget")
		await removeJobInput(hostPort, job.project, job.input);
}

/** How long a sealed input with no job may stay: a request seals it just before it queues the job. */
const UNQUEUED_INPUT_HOURS = 1;

/** How many projects with no resource job on record a pass sweeps, besides every one with a job. */
const SWEEP_BATCH = 20;

/**
 * The projects a pass sweeps (`sweepJobInputs`, `sweepGenerations`): every
 * project with a resource job on record, and, of the rest the workspace
 * knows (with a record, active or being forgotten, or that the host holds
 * records for, which is how a recovered one is known), a batch of
 * `SWEEP_BATCH` that moves on each minute, so every project is swept in
 * turn without a pass listing every project's secrets every minute, and
 * without keeping where the last pass stopped.
 */
async function sweptProjects(
	jobs: readonly ResourceJob[],
): Promise<readonly string[]> {
	const withJobs = new Set(jobs.map((job) => job.project));
	const [records, held] = await Promise.all([
		readProjects(hostPort),
		hostPort.records.listProjects(),
	]);
	const others = [
		...new Set([...records.map((record) => record.name), ...held]),
	]
		.filter((name) => !withJobs.has(name) && name !== CONSOLE_RECORDS_PROJECT)
		.sort();
	const turn = Math.floor(clock.timestamp() / 60_000);
	const from = others.length > 0 ? (turn * SWEEP_BATCH) % others.length : 0;
	return [
		...withJobs,
		...[...others.slice(from), ...others.slice(0, from)].slice(0, SWEEP_BATCH),
	];
}

/**
 * Remove sealed inputs no job in flight needs, in each of `projects`: a
 * finished job's, where removing it after the job finished was cut short,
 * and one sealed by a request that never queued its job (in a project with
 * no job on record at all, too), once it is old enough not to be one still
 * being queued.
 */
async function sweepJobInputs(
	jobs: readonly ResourceJob[],
	projects: readonly string[],
): Promise<void> {
	const needed = new Set(
		jobs.flatMap((job) =>
			isActive(job) && (job.action === "adopt" || job.action === "replace")
				? [`${job.project}/${job.input}`]
				: [],
		),
	);
	const known = new Set(jobs.map((job) => `${job.project}/${job.id}`));
	const cutoff = clock.timestamp() - UNQUEUED_INPUT_HOURS * 3_600_000;
	for (const project of projects)
		for (const name of await hostPort.secrets
			.list(project, SEALED_JOB_INPUT_STAGE)
			.catch((): string[] => [])) {
			const key = `${project}/${name}`;
			if (needed.has(key)) continue;
			if (!known.has(key)) {
				const sealedAt = (await readJobInput(hostPort, project, name))
					?.sealedAt;
				if (sealedAt && Date.parse(sealedAt) > cutoff) continue;
			}
			await removeJobInput(hostPort, project, name);
		}
}

/**
 * Remove sealed access generations no record names, in each of
 * `projects`: one a replaced record left behind where removing it was
 * cut short, or one sealed by work that never published it (see
 * `sweepAccessGenerations`). One project's failure is left for the next
 * pass.
 */
async function sweepGenerations(projects: readonly string[]): Promise<void> {
	for (const project of projects)
		await sweepAccessGenerations(
			hostPort,
			project,
			new Date(clock.iso()),
		).catch(() => undefined);
}

/**
 * Advance resource work: settle finished builds, then claim queued jobs and
 * start them, a build for Telos's own instances and the work itself for an
 * external database. Jobs wait for a running deploy of their project, and a
 * deploy waits for them. Only the scheduled worker calls this, and it
 * claims nothing once the pass is near the end of its lease (`startBy`).
 */
export async function refreshResourceJobs(
	busyWithDeploys: ReadonlySet<string>,
	/** No queued job is claimed at or after this timestamp (`WORKER_PASS`). */
	startBy = Number.POSITIVE_INFINITY,
): Promise<readonly ResourceJob[]> {
	for (const job of await listResourceJobs()) {
		if (job.status !== "running") continue;
		if (isExternalWork(job)) {
			// Cut short on an earlier pass: do it again, once no deploy of the project runs.
			if (!busyWithDeploys.has(job.project)) await runExternal(job, true);
			continue;
		}
		if (!job.buildId) {
			// Claimed, and cut short before it asked for its build: a delete with nothing to delete ends.
			if (await nothingToDelete(job)) await deletedNothing(job);
			else await start(job);
			continue;
		}
		await trackBuild(job, {
			finished: (build) =>
				update(job.id, (current) =>
					withState(
						current,
						build.status === "failed"
							? failed(
									current,
									stripVTControlCharacters(build.error),
									clock.iso(),
								)
							: succeeded(current, clock.iso()),
					),
				),
			save: (change) => update(job.id, change),
		});
	}
	// Each instance is its own stack, so resource jobs run side by side; only a deploy of
	// the same project, which reads their results, makes them wait, and on one instance a job
	// queued behind another (a delete behind its create) waits for that one to end.
	const claimed: string[] = [];
	if (clock.timestamp() < startBy)
		await mutate((all) => {
			claimed.length = 0;
			const busy = new Set(
				all.filter((job) => job.status === "running").map(instanceKey),
			);
			for (const job of [...all].reverse())
				if (
					job.status === "queued" &&
					!busyWithDeploys.has(job.project) &&
					!busy.has(instanceKey(job))
				) {
					claimed.push(job.id);
					busy.add(instanceKey(job));
				}
			return all.map((job) =>
				claimed.includes(job.id) ? withState(job, begin(clock.iso())) : job,
			);
		});
	for (const id of claimed) {
		const job = (await listResourceJobs()).find((found) => found.id === id);
		if (!job || job.status !== "running") continue;
		if (isExternalWork(job)) await runExternal(job, false);
		// A delete whose instance has no record (its create ended with nothing made): nothing to delete.
		else if (await nothingToDelete(job)) await deletedNothing(job);
		else await start(job);
	}
	const jobs = await listResourceJobs();
	const swept = await sweptProjects(jobs);
	await sweepJobInputs(jobs, swept);
	await sweepGenerations(swept);
	return jobs;
}
