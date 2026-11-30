import type { registry } from "~telos/browser";
import { href } from "../../routes.ts";
import { type Held, waitWords } from "./blockers.ts";

type Listed = Awaited<
	ReturnType<typeof registry.listDeploys>
>["deploys"][number];
/** Only a run in flight is listed with `retryable` and what it waits for. */
type WaitingFor = NonNullable<
	Extract<Listed, { readonly retryable: boolean }>["waitingFor"]
>;

/** What these words read of an attempt, as the deploys list has it. */
type Attempt = {
	readonly id: string;
	readonly action: string;
	readonly status: string;
	readonly createdAt: string;
	readonly waitingFor?: WaitingFor | undefined;
	/** A succeeded one's receipt: when what it deployed went live. */
	readonly receipt?: { readonly deployedAt: string } | undefined;
};

/**
 * Whether `attempt` came after the release live now (deployed at `deployedAt`): by the list's own
 * order (newest first) when the live release's attempt is listed, since attempts asked for in the
 * same second (or under a clock that stands still) share a time; by time only when it is not.
 */
export function newerThanLive(
	attempts: readonly Attempt[],
	attempt: Attempt,
	deployedAt: string | undefined,
): boolean {
	if (!deployedAt) return true;
	const live = attempts.findIndex((a) => a.receipt?.deployedAt === deployedAt);
	if (live >= 0) {
		const at = attempts.findIndex((a) => a.id === attempt.id);
		return at >= 0 && at < live;
	}
	return attempt.createdAt > deployedAt;
}

/**
 * An attempt an operator cancelled before it asked for a build: recorded as failed, but it changed
 * nothing, so it is no failure to report; what came before it stands. Told by the words the
 * registry records it with (`endByOperator`).
 */
export const wasCancelled = (attempt: {
	readonly status: string;
	readonly error?: string | undefined;
}) =>
	attempt.status === "failed" &&
	/^Cancelled by an operator/u.test(attempt.error ?? "");

/** How far a status has got: a later reading never takes one back. */
const RANK: Record<string, number> = {
	queued: 0,
	running: 1,
	succeeded: 2,
	failed: 2,
};

/**
 * A deploys list with the attempt `id`'s status taken from its activity when that has got further:
 * read after the list, in the same look, it is the newer of the two.
 */
export function withActivity<
	L extends {
		readonly deploys: readonly {
			readonly id: string;
			readonly kind: string;
			readonly status: string;
		}[];
	},
>(
	listed: L,
	id: string | undefined,
	activity: { readonly status: string } | null,
): L {
	if (!id || !activity) return listed;
	return {
		...listed,
		deploys: listed.deploys.map((entry) =>
			entry.id === id &&
			entry.kind !== "reap" &&
			(RANK[activity.status] ?? 0) > (RANK[entry.status] ?? 0)
				? { ...entry, status: activity.status }
				: entry,
		),
	};
}

/** A queued deploy in one sentence, whatever words say why: "Queued, waiting for Analytics to finish creating." */
export function queuedSentence(detail: string | null | undefined): string {
	if (!detail) return "Queued.";
	const said = detail.replace(/\.$/u, "");
	return `Queued, ${said.charAt(0).toLowerCase()}${said.slice(1)}.`;
}

/** What a resource job is doing, as "waiting for Analytics to finish …" ends. */
const JOB_ENDS: Record<
	Extract<WaitingFor, { kind: "resource" }>["action"],
	string
> = {
	create: "creating",
	adopt: "being added",
	replace: "changing its URL",
	destroy: "being deleted",
	forget: "being removed",
};

/**
 * Why a queued deploy has not started, in words: "waiting for Analytics to
 * finish creating", "waiting for another deploy of this project (pr-5)",
 * "waiting for a worker". Only what the server said (`waitingFor`).
 */
export function waitingWords(
	waiting: WaitingFor | undefined,
	environment: string,
): string | null {
	if (!waiting) return null;
	switch (waiting.kind) {
		case "resource":
			return `waiting for ${waiting.name}${waiting.stage === environment ? "" : ` in ${waiting.stage}`} to finish ${JOB_ENDS[waiting.action]}`;
		case "deploy":
			return waiting.target === environment
				? "waiting for an earlier deploy of this environment"
				: `waiting for another deploy of this project (${waiting.target})`;
		default:
			return "waiting for a worker";
	}
}

/** What a queued job on a database must wait for, in words, with the way to it. */
export type JobWait = {
	/** For the card's status line, after "Waiting · ": "deploy of pr-5 is running". */
	readonly short: string;
	/** For the drawer: why, and when it starts. */
	readonly long: string;
	/** What it waits for, when that has a page: a deploy's. */
	readonly link: { readonly label: string; readonly href: string } | null;
};

/** "being created", "being deleted": a job on a database, as what it is doing. */
const JOB_DOING: Record<
	Extract<WaitingFor, { kind: "resource" }>["action"],
	string
> = {
	create: "being created",
	adopt: "being added",
	replace: "having its URL changed",
	destroy: "being deleted",
	forget: "being removed",
};

/**
 * Why a queued job on the database `name` has not started, from what the
 * server said (`jobWaitingFor`): a deploy of the project running, or
 * starting first; another job on the same database; or the worker.
 */
export function jobWaitWords(
	waiting: WaitingFor | undefined,
	{
		project,
		environment,
		name,
		action,
	}: {
		readonly project: string;
		readonly environment: string;
		/** The database the job is on. */
		readonly name: string;
		/** The job's own work, as "Waiting to be …" says it: "created", "deleted". */
		readonly action: string;
	},
): JobWait | null {
	if (!waiting) return null;
	switch (waiting.kind) {
		case "deploy": {
			const pr = /^pr-(\d+)$/u.exec(waiting.target)?.[1];
			const which =
				waiting.target === environment
					? `this environment (${environment})`
					: waiting.target;
			const link = {
				label: `View the deploy of ${waiting.target} ›`,
				href: pr
					? href.pull(project, Number(pr))
					: href.environment(project, waiting.target, "deploys"),
			};
			return waiting.status === "running"
				? {
						short: `deploy of ${waiting.target} is running`,
						long: `A deploy of ${which} is running, and no database of a project is ${action} while one of its deploys runs. ${name} starts once that deploy ends.`,
						link,
					}
				: {
						short: `deploy of ${waiting.target} starts first`,
						long: `A deploy of ${which} is queued and starts first; ${name} waits for it to end.`,
						link,
					};
		}
		case "resource":
			return {
				short: `waits for its ${waiting.action === "create" ? "create" : "earlier job"}`,
				long: `${name} is still ${JOB_DOING[waiting.action]}; one job runs on a database at a time, so this one starts once that ends.`,
				link: null,
			};
		default:
			return {
				short: "for the worker",
				long: `Nothing holds it: it starts on the worker's next pass, within a minute.`,
				link: null,
			};
	}
}

/** How far a deploy has got, as a canvas says it: on the corner, and on each card it changes. */
export type DeployProgress = {
	/** The attempt it is about. */
	readonly attempt: string;
	readonly stage: "queued" | "building" | "deploying" | "failed";
	/** A few words for a card: "Queued", "Building…", "Deploying…", "Deploy failed". */
	readonly label: string;
	/** Why it waits, when queued: "waiting for Analytics to finish creating". */
	readonly detail: string | null;
	/** The attempt, its progress and log. */
	readonly href: string;
	readonly tone: "accent" | "warn" | "bad";
	readonly working: boolean;
};

/** A deploy's activity phase (`deployActivity`) as a stage of what a card shows. */
export function stageOfPhase(
	phase: string,
): "queued" | "building" | "deploying" {
	if (phase === "Queued") return "queued";
	if (phase === "Deploying resources" || phase === "Recording result")
		return "deploying";
	return "building";
}

/** A deploy (not a removal) of `environment` and how far it has got; null when there is nothing to show. */
export function progressOf({
	project,
	environment,
	latest,
	deployedAt,
	phase,
	held = [],
	link: linked,
	deploys,
}: {
	readonly project: string;
	readonly environment: string;
	/** The latest attempt on the environment. */
	readonly latest: Attempt | undefined;
	/** When the live release was deployed. */
	readonly deployedAt: string | undefined;
	/** Its phase as `deployActivity` last said, if read. */
	readonly phase: string | null;
	/**
	 * Everything the project's resource work holds its deploys for (readiness's `waitsFor`): a
	 * deploy queued behind resource work names all of it, as the header does, not one at a time.
	 */
	readonly held?: readonly Held[];
	/** Where its progress and log are shown; the Deployments page's attempt when not given. */
	readonly link?: string | undefined;
	/** The environment's attempts, newest first: whether a failure is newer than what is live is read from their order. */
	readonly deploys?: readonly Attempt[] | undefined;
}): DeployProgress | null {
	if (!latest || latest.action !== "deploy") return null;
	const link =
		linked ?? href.deploymentAttempt(project, environment, latest.id);
	if (latest.status === "queued")
		return {
			attempt: latest.id,
			stage: "queued",
			label: "Queued",
			detail:
				(latest.waitingFor?.kind === "resource" && held.length
					? waitWords([], held, environment)
					: null) ?? waitingWords(latest.waitingFor, environment),
			href: link,
			tone: "warn",
			working: true,
		};
	if (latest.status === "running") {
		const stage = phase ? stageOfPhase(phase) : "building";
		return {
			attempt: latest.id,
			stage: stage === "queued" ? "building" : stage,
			label: stage === "deploying" ? "Deploying…" : "Building…",
			detail: null,
			href: link,
			tone: "accent",
			working: true,
		};
	}
	if (
		latest.status === "failed" &&
		newerThanLive(deploys ?? [latest], latest, deployedAt)
	)
		return {
			attempt: latest.id,
			stage: "failed",
			label: "Deploy failed",
			detail: null,
			href: link,
			tone: "bad",
			working: false,
		};
	return null;
}
