/**
 * Where a piece of worker-run work stands: a deploy run, a resource job, or
 * reading a commit's requirements. Each is queued, then claimed and started
 * as a build, then finished one way or the other.
 *
 * Once the worker has asked the executor for a build (`startRequestedAt`),
 * a build may exist that nothing records. From then on the work ends only
 * on evidence about that build: it is found (`buildId`) and finishes, or it
 * is established that none exists (the executor refused the request, or a
 * search covered every build: `noBuild`), or an operator forces it to
 * fail (`forceFailed`), which leaves it counted as possibly built. No error
 * while recovering ends it (`startFailed`).
 *
 * Who ends work in flight, by one rule (`operatorEnd`): before the executor
 * has been asked (`Queued`, `NotAsked`) an operator may cancel it, and it
 * reads as having changed nothing; once asked with no build on record
 * (`Asked`), an operator may force it to fail only while the worker says it
 * is recovering; a `Building` one ends only with its build, holding its
 * locks even while its status cannot be read (`unreadable`, shown so an
 * operator can repair the access).
 */
export type Execution = Queued | Running | Succeeded | Failed;
export type ExecutionStatus = Execution["status"];

export type Queued = { readonly status: "queued" };

/** Running work: claimed, and in one of three positions towards its build. */
export type Running = NotAsked | Asked | Building;

type Claimed = {
	readonly status: "running";
	readonly startedAt: string;
};

/**
 * Claimed, and the executor not yet asked for a build. The worker writes
 * `startRequestedAt` before it asks, only while the work is still running,
 * so a cancel and the ask cannot both happen.
 */
export type NotAsked = Claimed & {
	readonly buildId?: never;
	readonly logsUrl?: never;
	readonly startRequestedAt?: never;
	readonly recovering?: never;
	readonly unreadable?: never;
};

/** The worker asked the executor for this work's build (or was about to), and none is on record: one may exist. */
export type Asked = Claimed & {
	readonly buildId?: never;
	readonly logsUrl?: never;
	/** When the worker first asked, written before it asks. Cleared only by `noBuild`. */
	readonly startRequestedAt: string;
	/**
	 * Why the last attempt to start or find the build left unknown whether
	 * it exists. Only while set may an operator force the work to fail.
	 */
	readonly recovering?: string;
	readonly unreadable?: never;
};

/** The executor accepted the build: it ends with that build. */
export type Building = Claimed & {
	readonly buildId: string;
	readonly logsUrl?: string;
	readonly startRequestedAt?: never;
	readonly recovering?: never;
	/**
	 * The build's status could not be read on the worker's last look: the
	 * last error, and the first failed look in a row. It ends nothing.
	 */
	readonly unreadable?: StatusUnreadable;
};

/** Why a build's status could not be read, and since when. */
export type StatusUnreadable = {
	readonly reason: string;
	readonly since: string;
};

/** Record that running work's build status could not be read now, keeping since when. Any other state is left as it is. */
export function statusUnreadable<T extends Execution>(
	state: T,
	buildId: string,
	reason: string,
	at: string,
): T {
	if (state.status !== "running" || state.buildId !== buildId) return state;
	return {
		...state,
		unreadable: { reason, since: state.unreadable?.since ?? at },
	};
}

/** Running work whose build's status was read again: whatever kept it from being read is over. */
export function statusRead<T extends Execution>(state: T): T {
	if (state.status !== "running" || !state.unreadable) return state;
	const { unreadable: _unreadable, ...rest } = state;
	return rest as T;
}

export type Succeeded = {
	readonly status: "succeeded";
	readonly startedAt?: string;
	readonly finishedAt: string;
	readonly buildId?: string;
	readonly logsUrl?: string;
};

export type Failed = {
	readonly status: "failed";
	readonly startedAt?: string;
	readonly finishedAt: string;
	readonly buildId?: string;
	readonly logsUrl?: string;
	readonly error: string;
	/** A build was asked for and never found, nor shown not to exist: it may have built. */
	readonly startRequestedAt?: string;
	/** An operator failed it while its build could not be found (`forceFailed`). */
	readonly forced?: true;
};

/** Whether the work still needs the worker: queued or running. */
export function isActive(state: Execution): state is Queued | Running {
	return state.status === "queued" || state.status === "running";
}

/**
 * Whether the work failed before any build was accepted for it, where it
 * recorded the step it stopped at (`phase`). Nothing of it ran, so it
 * changed nothing, and its inputs are never what anything is removed with.
 * A failure with no phase may have run, and one that asked for a build
 * never found (`startRequestedAt`) may have built: neither is one.
 */
export function failedBeforeBuild(state: {
	readonly status: Execution["status"];
	readonly buildId?: string | undefined;
	readonly startRequestedAt?: string | undefined;
	readonly phase?: string | undefined;
}): boolean {
	return (
		state.status === "failed" &&
		state.buildId === undefined &&
		state.startRequestedAt === undefined &&
		state.phase !== undefined
	);
}

/** Claimed now, the executor not yet asked. */
export function begin(at: string): NotAsked {
	return { status: "running", startedAt: at };
}

/**
 * Whether running work asked the executor for a build that is not on
 * record: one may exist. Such work keeps its locks; the worker looks for
 * the build by the work's identity before it does anything else.
 */
export function unrecordedStart(state: Execution): state is Asked {
	return state.status === "running" && state.startRequestedAt !== undefined;
}

/** Whether work has provably asked the executor for nothing: it has built nothing. */
export function notAsked(state: Execution): state is Queued | NotAsked {
	return (
		state.status === "queued" ||
		(state.status === "running" &&
			state.buildId === undefined &&
			state.startRequestedAt === undefined)
	);
}

/** About to ask the executor for the build: from now on one may exist. Written before asking. */
export function requestStart(state: Running, at: string): Asked | Building {
	if (state.buildId !== undefined) return state;
	return {
		status: "running",
		startedAt: state.startedAt,
		startRequestedAt: state.startRequestedAt ?? at,
		...(state.recovering !== undefined ? { recovering: state.recovering } : {}),
	};
}

/**
 * What the executor answered the one request to start some work's build
 * (`askForBuild`): it started (or found) the build; it refused, which is
 * evidence that the request started nothing (since the work began or since
 * a search established no build exists: a refusal of a later request says
 * nothing about an earlier one); or no answer says either, and a build may
 * exist. Only the executor's own answer is ever read as a
 * refusal: an error saving it says nothing about whether a build exists.
 */
export type StartAnswer =
	| {
			readonly status: "started";
			readonly build: { readonly buildId: string; readonly logsUrl?: string };
	  }
	| {
			readonly status: "refused";
			readonly reason: string;
	  }
	| { readonly status: "unknown"; readonly reason: string };

/** Running work after the executor answered the request for its build. */
export function answered(
	state: Running,
	answer: StartAnswer,
	at: string,
): Running | Failed {
	switch (answer.status) {
		case "started":
			return accepted(state, answer.build);
		case "refused":
			return startFailed(state, answer.reason, at, "refused");
		default:
			return startFailed(state, answer.reason, at);
	}
}

/** No build exists, as a refused start or a search covering every build showed: the work no longer holds an uncertain start. */
export function noBuild(state: Running): Running {
	return unrecordedStart(state) ? begin(state.startedAt) : state;
}

/**
 * What a search for one work's build, by the work's identity, found: the
 * build; that none exists, established by looking at every build since
 * the work began; or neither, and why.
 */
export type BuildSearch =
	| {
			readonly status: "found";
			readonly build: { readonly buildId: string; readonly logsUrl?: string };
	  }
	| { readonly status: "absent" }
	| { readonly status: "unknown"; readonly reason: string };

/** Said to the operator of a run or job whose build cannot be found: what ends it. */
export const OPERATOR_RELEASE = "Mark it as failed to release the project.";

/** Shown before the reason on a run or job whose start is being recovered. */
export const RECOVERY_NOTE = "Awaiting build recovery: ";

/**
 * Running work with an unrecorded start, after its build was looked for:
 * accepted when found; free to ask afresh when none exists; else still
 * recovering, and saying why.
 */
export function searched(
	state: Asked,
	search: BuildSearch,
	/** What ends the work if its build is never found, said to the operator. */
	release = "",
): Running {
	switch (search.status) {
		case "found":
			return accepted(state, search.build);
		case "absent":
			return noBuild(state);
		default:
			return recovering(
				state,
				`Could not establish whether its build started (${search.reason}). It holds its project until the build is found or shown not to exist.${release ? ` ${release}` : ""}`,
			);
	}
}

/**
 * How a failed attempt to start (or find) running work's build leaves it:
 * while a build may exist that nothing records (`unrecordedStart`), it
 * stays running and recovering, whatever the error; otherwise, or once
 * the executor `refused` the one request for it (evidence that no build
 * exists), it fails, having changed nothing.
 */
export function startFailed(
	state: Running,
	error: string,
	at: string,
	evidence?: "refused",
): Running | Failed {
	const settled = evidence === "refused" ? noBuild(state) : state;
	return unrecordedStart(settled)
		? recovering(settled, error)
		: failed(settled, error, at);
}

/** The executor accepted the build: whatever recovery was under way is over. */
export function accepted(
	state: Running,
	build: { readonly buildId: string; readonly logsUrl?: string },
): Building {
	return {
		status: "running",
		startedAt: state.startedAt,
		buildId: build.buildId,
		...(build.logsUrl ? { logsUrl: build.logsUrl } : {}),
	};
}

/** The start is uncertain (`reason`): the work keeps its locks while the worker looks for its build. */
export function recovering(state: Asked, reason: string): Asked {
	return { ...state, recovering: reason };
}

/** What a finished state keeps of how it ran. */
function ran(state: Execution) {
	return state.status === "queued"
		? {}
		: {
				...(state.startedAt ? { startedAt: state.startedAt } : {}),
				...(state.buildId ? { buildId: state.buildId } : {}),
				...(state.logsUrl ? { logsUrl: state.logsUrl } : {}),
			};
}

export function succeeded(state: Execution, at: string): Succeeded {
	return { status: "succeeded", ...ran(state), finishedAt: at };
}

/**
 * The work failed. A build asked for and not on record is never
 * forgotten: the failure keeps `startRequestedAt`, so it is read as
 * possibly built.
 */
export function failed(state: Execution, error: string, at: string): Failed {
	const requested =
		(state.status === "running" || state.status === "failed") &&
		state.buildId === undefined
			? state.startRequestedAt
			: undefined;
	return {
		status: "failed",
		...ran(state),
		...(requested ? { startRequestedAt: requested } : {}),
		...(state.status === "failed" && state.forced ? { forced: true } : {}),
		finishedAt: at,
		error,
	};
}

/** An operator fails running work whose build could be neither found nor shown not to exist: it may have built. */
export function forceFailed(state: Asked, error: string, at: string): Failed {
	return { ...failed(state, error, at), forced: true };
}

/** What an operator may do to end work in flight, by the rule `Execution` states; undefined when it ends on its own. */
export function operatorEnd(state: Execution): "cancel" | "force" | undefined {
	if (notAsked(state)) return "cancel";
	if (unrecordedStart(state) && state.recovering !== undefined) return "force";
	return undefined;
}

/** What an operator's end of work in flight is recorded with: the failure, and which act it was. */
export type OperatorEnded = {
	readonly act: "cancelled" | "forced";
	readonly state: Failed;
};

/**
 * End work in flight as an operator asked (`operatorEnd`): work that has
 * asked the executor for nothing is cancelled, recorded failed, not
 * forced; undefined when neither act applies.
 */
export function endByOperator(
	state: Execution,
	at: string,
	what = "it",
): OperatorEnded | undefined {
	switch (operatorEnd(state)) {
		case "cancel":
			return {
				act: "cancelled",
				state: failed(
					state,
					`Cancelled by an operator before ${what} asked for a build: nothing was built.`,
					at,
				),
			};
		case "force": {
			// `operatorEnd` found an unrecorded start being recovered.
			const asked = state as Asked;
			return {
				act: "forced",
				state: forceFailed(
					asked,
					`Marked as failed while its build could not be found${asked.recovering ? ` (${asked.recovering})` : ""}. It may have run.`,
					at,
				),
			};
		}
		default:
			return undefined;
	}
}

/** Why a stored record cannot be read: it is not in the one shape this console stores, and is to be removed by hand. */
export function unreadableRecord(where: string, what: string): Error {
	return new Error(
		`${where} is not in the shape this console stores (${what}). Records from an earlier console are not read: remove it.`,
	);
}

/** A stored record's fields, to be checked one by one. */
export type StoredFields = Partial<Record<string, unknown>>;

/** `value` as a record's fields, or undefined when it is not an object. */
export function storedFields(value: unknown): StoredFields | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as StoredFields)
		: undefined;
}

/** Read a stored execution state, or throw (`unreadableRecord`). Only its own fields are returned. */
export function decodeExecution(
	stored: StoredFields,
	where: string,
): Execution {
	const bad = (what: string) => unreadableRecord(where, what);
	const text = (field: string, required: boolean): string | undefined => {
		const value = stored[field];
		if (value === undefined && !required) return undefined;
		if (typeof value !== "string") throw bad(field);
		return value;
	};
	const optional = <K extends string>(field: K) => {
		const value = text(field, false);
		return (value === undefined ? {} : { [field]: value }) as {
			readonly [P in K]?: string;
		};
	};
	switch (stored.status) {
		case "queued":
			return { status: "queued" };
		case "running": {
			const startedAt = text("startedAt", true) as string;
			const buildId = text("buildId", false);
			const startRequestedAt = text("startRequestedAt", false);
			const recovering = text("recovering", false);
			if (buildId !== undefined) {
				// A build on record ends any uncertain start (`accepted`): nothing writes both.
				if (startRequestedAt !== undefined || recovering !== undefined)
					throw bad("buildId with startRequestedAt or recovering");
				const unreadable = storedFields(stored.unreadable);
				if (
					stored.unreadable !== undefined &&
					(typeof unreadable?.reason !== "string" ||
						typeof unreadable.since !== "string")
				)
					throw bad("unreadable");
				return {
					status: "running",
					startedAt,
					buildId,
					...optional("logsUrl"),
					...(unreadable
						? {
								unreadable: {
									reason: unreadable.reason as string,
									since: unreadable.since as string,
								},
							}
						: {}),
				};
			}
			if (stored.logsUrl !== undefined || stored.unreadable !== undefined)
				throw bad("logsUrl or unreadable without buildId");
			if (startRequestedAt !== undefined)
				return {
					status: "running",
					startedAt,
					startRequestedAt,
					...(recovering !== undefined ? { recovering } : {}),
				};
			if (recovering !== undefined)
				throw bad("recovering without startRequestedAt");
			return { status: "running", startedAt };
		}
		case "succeeded":
			return {
				status: "succeeded",
				...optional("startedAt"),
				...optional("buildId"),
				...optional("logsUrl"),
				finishedAt: text("finishedAt", true) as string,
			};
		case "failed":
			if (stored.forced !== undefined && stored.forced !== true)
				throw bad("forced");
			// A failure keeps an unanswered request only while no build is on record (`failed`).
			if (stored.buildId !== undefined && stored.startRequestedAt !== undefined)
				throw bad("buildId with startRequestedAt");
			return {
				status: "failed",
				...optional("startedAt"),
				...optional("buildId"),
				...optional("logsUrl"),
				...optional("startRequestedAt"),
				...(stored.forced === true ? { forced: true as const } : {}),
				finishedAt: text("finishedAt", true) as string,
				error: text("error", true) as string,
			};
		default:
			throw bad("status");
	}
}

/**
 * A state as the browser sees it, flat. `error` is why the work failed or,
 * while it runs, why its start is being recovered (after `note`), or why
 * its build's status cannot be read.
 */
export function presentExecution(
	state: Execution,
	note = "",
): {
	readonly status: ExecutionStatus;
	readonly startedAt?: string;
	readonly finishedAt?: string;
	readonly buildId?: string;
	readonly logsUrl?: string;
	readonly error?: string;
	readonly startRequestedAt?: string;
	readonly forced?: true;
	readonly statusUnreadable?: StatusUnreadable;
} {
	const unreadable = state.status === "running" ? state.unreadable : undefined;
	const error =
		state.status === "failed"
			? state.error
			: state.status === "running" && state.recovering !== undefined
				? `${note}${state.recovering}`
				: unreadable
					? `Its build's status cannot be read (since ${unreadable.since}): ${unreadable.reason}. It ends only with its build, and holds its project until then: restore the workspace's access to the build to let it finish.`
					: undefined;
	return {
		status: state.status,
		...ran(state),
		...(state.status === "succeeded" || state.status === "failed"
			? { finishedAt: state.finishedAt }
			: {}),
		...(error ? { error } : {}),
		...((state.status === "running" || state.status === "failed") &&
		state.startRequestedAt
			? { startRequestedAt: state.startRequestedAt }
			: {}),
		...(state.status === "failed" && state.forced ? { forced: true } : {}),
		...(unreadable ? { statusUnreadable: unreadable } : {}),
	};
}
