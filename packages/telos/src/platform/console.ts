import type { StoredConfigDocument } from "./config-document.ts";
import type { SourceIdentity } from "./source.ts";
import type { Target } from "./targets.ts";
/**
 * The project the console keeps its own records under: the one project in
 * the workspace that holds no application's records. (The console's
 * application itself deploys as another project, `console`.)
 */
export const CONSOLE_RECORDS_PROJECT = "telos-console";

/** Where the console keeps its records under `CONSOLE_RECORDS_PROJECT`. These are storage keys: a value here never changes. */
export const CONSOLE_STORES = {
	/** Deploy runs, one sealed list. */
	runs: { stage: "deploys", name: "RunsV3" },
	/** Resource jobs, one sealed list beside the runs. */
	resourceJobs: { stage: "deploys", name: "ResourceJobs" },
	/** Project records, one sealed index. */
	projects: { stage: "apps", name: "Applications" },
	/** Workspace connections and shared custom secrets. */
	connections: { stage: "connections" },
	/** Finished deploys, one list per project. */
	history: { stage: "history" },
	/** Rollbacks someone resumed from, per `<project>:<environment>`. */
	rollbacks: { stage: "rollbacks" },
	/** Preview approvals, per `<project>:<pull request>`. */
	approvals: { stage: "approvals" },
	/** Requirements readings, per commit. */
	inspections: { stage: "inspections" },
	/** Markers and backups of finished workspace migrations. */
	migrations: { stage: "migrations" },
	/** The worker's lease on reconciliation. */
	workerLease: { stage: "worker", name: "lease" },
	/** One-time `telos login` codes, one per code. */
	logins: { stage: "logins" },
} as const;

/**
 * How long one worker pass may take, and the lease it holds while it does:
 * one definition, read where the worker's Lambda is defined
 * (`timeoutSeconds`) and where a pass takes its lease.
 *
 * Exclusion between work is by lease and by reading: one pass at a time
 * holds the lease, and a deploy and a resource job of one project never
 * run together because each is claimed only while a read of the other's
 * queue shows none running. That read and the claim are not one atomic
 * step, so the exclusion holds only while no two passes overlap, which is
 * what this bounds: the Lambda is stopped at `timeoutSeconds`, well before
 * the lease (`leaseSeconds`) lets another pass in, and a pass claims no new
 * work after `startBySeconds`, so what it claims is started while it still
 * holds the lease. There is no renewal and no fencing token.
 *
 * Were exclusion ever violated, records still stay sound: every write of
 * an instance's create or removal after its first is conditional on the
 * record still carrying that operation's claim (`OperationClaim`), and a
 * preview's record is written only over the record read
 * (`putPreviewIfUnchanged`), so overlapping work fails rather than
 * overwriting what the other did.
 */
export const WORKER_PASS = {
	timeoutSeconds: 120,
	leaseSeconds: 180,
	startBySeconds: 90,
} as const;

/** The least time a lease outlasts the Lambda that holds it, and a pass's last claim comes before its timeout. */
export const WORKER_PASS_MARGIN_SECONDS = 30;

/** Why these limits would let two passes overlap, or a pass claim work it cannot start; undefined when they cannot. */
export function workerPassProblem(pass: {
	readonly timeoutSeconds: number;
	readonly leaseSeconds: number;
	readonly startBySeconds: number;
}): string | undefined {
	if (pass.leaseSeconds < pass.timeoutSeconds + WORKER_PASS_MARGIN_SECONDS)
		return `The worker's lease (${pass.leaseSeconds}s) must outlast its timeout (${pass.timeoutSeconds}s) by at least ${WORKER_PASS_MARGIN_SECONDS}s, or two passes could overlap.`;
	if (pass.startBySeconds > pass.timeoutSeconds - WORKER_PASS_MARGIN_SECONDS)
		return `The worker stops claiming work at ${pass.startBySeconds}s; it must be at least ${WORKER_PASS_MARGIN_SECONDS}s before its timeout (${pass.timeoutSeconds}s).`;
	return undefined;
}

/**
 * The worker protocol this console speaks: what a console worker (the
 * application's own Telos, run at the deployed commit) records with the
 * requirements it reads (`catalog --record`). Raised whenever what the
 * console relies on a worker to do changes. A commit whose Telos records
 * another protocol, or none, is refused: its Telos is too old.
 */
export const WORKER_PROTOCOL = 1;

/**
 * The secret stage, under a project, where a console worker records the
 * requirements it read at one commit, by inspection id. Reserved: no
 * environment name can start with `_`.
 */
export const REQUIREMENTS_STAGE = "_inspections";

/**
 * Frozen input supplied only to a console worker job (a deploy, or reading
 * a commit's requirements). Contains references, never secret values.
 */
export type ConsoleWorkerSnapshot = {
	readonly project: string;
	readonly runId: string;
	readonly sha: string;
	/** The SHA-256 of `config` as JSON, checked by the worker: the document's revision, not a deployment-settings revision. */
	readonly configRevision: string;
	/** The run's deployment-settings revision, recorded on the receipt. */
	readonly settingsRevision?: string;
	/** The settings as they were frozen, in whatever version they were stored. */
	readonly config: StoredConfigDocument;
};

/**
 * A deploy run's snapshot: what the run does, and to which target as the
 * console resolved it. The worker acts on exactly this target, checked
 * against the records (`confirmTarget`), and never classifies the stage
 * name again.
 */
export type ConsoleDeploySnapshot = ConsoleWorkerSnapshot & {
	readonly action: "deploy" | "destroy";
	readonly target: Target;
	/** The repository and directory the run deploys, recorded on a preview it creates. */
	readonly source?: SourceIdentity;
};

/**
 * A snapshot as a worker reads it: a deploy run's, with its action and
 * target, or an inspection's (`catalog --record`), which deploys nothing
 * and carries neither.
 */
export type ReceivedDeploySnapshot =
	| ConsoleDeploySnapshot
	| (ConsoleWorkerSnapshot & {
			readonly action?: undefined;
			readonly target?: undefined;
			readonly source?: undefined;
	  });
