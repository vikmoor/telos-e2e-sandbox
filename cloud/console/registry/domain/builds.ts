import { stripVTControlCharacters } from "node:util";
import { clock } from "telos/clock";
import {
	type BuildState,
	executor,
	type FindInput,
	type Search,
	type StartInput,
} from "~registry/ports/executor/executor.port.ts";
import {
	type Execution,
	type Running,
	type StartAnswer,
	type StatusUnreadable,
	statusRead,
	statusUnreadable,
	unrecordedStart,
} from "./execution.ts";

/**
 * Look for work's build by its identity (`Executor.find`), from when the
 * work began; a search that fails is `unknown`, with why.
 */
export async function findBuild(input: FindInput): Promise<Search> {
	try {
		return await executor.find(input);
	} catch (error) {
		return { status: "unknown", reason: (error as Error).message };
	}
}

/**
 * Ask the executor for work's build: its answer to this one request, and
 * nothing else (`StartAnswer`). Only this call is inside the catch that
 * can yield evidence that no build exists; saving the answer is outside,
 * so an error saving it is never read as the executor refusing.
 */
export async function askForBuild(input: StartInput): Promise<StartAnswer> {
	try {
		const outcome = await executor.start(input);
		return outcome.status === "started"
			? outcome
			: {
					status: "refused",
					reason: outcome.reason,
				};
	} catch (error) {
		return { status: "unknown", reason: (error as Error).message };
	}
}

/** How many times saving what the executor answered is tried in one pass. */
export const RECORD_ATTEMPTS = 3;

/**
 * Save what the executor answered (`answer`) with `write`, tried a few
 * times. A build it started is never lost to a failed save: the work keeps
 * `startRequestedAt`, written before it asked, so a save that never
 * succeeds leaves it running with its start unrecorded, holding its locks,
 * and the next pass finds the build by the work's identity (`findBuild`).
 * That case resolves; any other answer's failure to save is thrown.
 */
export async function recordAnswer(
	answer: StartAnswer,
	write: () => Promise<unknown>,
): Promise<void> {
	for (let attempt = 1; ; attempt++) {
		try {
			await write();
			return;
		} catch (error) {
			if (attempt >= RECORD_ATTEMPTS) {
				if (answer.status === "started") return;
				throw error;
			}
		}
	}
}

/** The steps of starting one piece of work's build that differ between kinds of work (`startBuild`). */
export type StartSteps = {
	/** How the work's build is found: its identity, project, and when it began. */
	readonly find: Omit<FindInput, "requestedAt">;
	/** Save what the search found (`searched`): false when the work is no longer running. */
	readonly searched: (search: Search) => Promise<boolean>;
	/**
	 * Everything before asking, which may throw: what to ask the executor
	 * for, or undefined when the work stopped on its own terms.
	 */
	readonly prepare: () => Promise<StartInput | undefined>;
	/** Write `requestStart`, only while the work is running: whether asking is now on record. */
	readonly requestStart: () => Promise<boolean>;
	/** Save an error before the executor was asked (`startFailed`): it is never evidence about a build. */
	readonly failedBeforeAsking: (message: string) => Promise<unknown>;
	/** Save the executor's answer (`answered`). */
	readonly answered: (answer: StartAnswer) => Promise<unknown>;
};

/**
 * Start running work's build, or recover one whose start is uncertain.
 * Work that may have asked on an earlier pass (`unrecordedStart`) looks
 * for its build by its identity before anything that can fail, and carries
 * on only once it is shown not to exist; found, the next pass tracks it,
 * and otherwise it stays recovering, holding its locks. Asking is on record
 * before the executor is asked, written only while the work still runs, so
 * an operator's cancel and the ask cannot both happen.
 */
export async function startBuild(
	state: Running,
	steps: StartSteps,
): Promise<void> {
	if (unrecordedStart(state)) {
		const search = await findBuild({
			...steps.find,
			requestedAt: state.startRequestedAt,
		});
		const running = await steps.searched(search);
		if (search.status !== "absent" || !running) return;
	}
	let ask: StartInput | undefined;
	try {
		ask = await steps.prepare();
		if (!ask || !(await steps.requestStart())) return;
	} catch (error) {
		await steps.failedBeforeAsking((error as Error).message);
		return;
	}
	const answer = await askForBuild(ask);
	await recordAnswer(answer, () => steps.answered(answer));
}

/** A change to work's state that keeps its kind of record. */
export type StateChange = <T extends Execution>(state: T) => T;

/**
 * Read a recorded build's status and act on it: a finished build is
 * passed to `finished`; one still running clears any record of its status
 * being unreadable. Any error (reading it, or `finished`) is recorded as
 * the status being unreadable, and why: the work ends only with its build,
 * and is read again on the next pass.
 */
export async function trackBuild(
	state: { readonly buildId: string; readonly unreadable?: StatusUnreadable },
	steps: {
		readonly finished: (
			build: Exclude<BuildState, { status: "running" }>,
		) => Promise<unknown>;
		readonly save: (change: StateChange) => Promise<unknown>;
	},
): Promise<void> {
	const { buildId } = state;
	try {
		const build = await executor.status(buildId);
		if (build.status !== "running") await steps.finished(build);
		else if (state.unreadable) await steps.save(statusRead);
	} catch (error) {
		const reason = stripVTControlCharacters((error as Error).message);
		if (state.unreadable?.reason !== reason)
			await steps
				.save((current) =>
					statusUnreadable(current, buildId, reason, clock.iso()),
				)
				.catch(() => undefined);
	}
}
