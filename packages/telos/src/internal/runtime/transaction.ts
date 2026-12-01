import { AsyncLocalStorage } from "node:async_hooks";

export type AfterCommitCallback = () => void | Promise<void>;

/**
 * One unit of work in flight. Holds the open transaction per database
 * (by resource key) and the callbacks to run once the outermost commit
 * succeeds. Nested units of work join this frame.
 */
export type UnitOfWorkFrame = {
	readonly transactions: Map<string, unknown>;
	readonly afterCommit: AfterCommitCallback[];
	/** Savepoint callbacks must be awaited sequentially on each transaction. */
	activeSavepoint?: boolean;
	readonly savepointDatabase?: string;
	/** Databases whose outbox this unit of work already asked to relay after commit. */
	relayQueued?: Set<string>;
};

/** A background job submitted inside a unit of work, before it has an ID. */
export type PendingJob = {
	readonly id?: string;
	readonly databaseKey?: string;
	readonly operation: string;
	readonly input: unknown;
	readonly key?: string;
	readonly fingerprint: string;
	readonly maxAttempts: number;
};

type OutboxRecorder = (
	frame: UnitOfWorkFrame,
	job: PendingJob,
) => Promise<{ readonly id: string; readonly operation: string }>;

let outboxRecorder: OutboxRecorder | undefined;

/** The database module owns the outbox; it registers here so the runtime need not import it. */
export function setOutboxRecorder(recorder: OutboxRecorder): void {
	outboxRecorder = recorder;
}

/** Write the job into the open transaction so it commits or rolls back with the data. */
export function recordInUnitOfWork(
	frame: UnitOfWorkFrame,
	job: PendingJob,
): Promise<{ readonly id: string; readonly operation: string }> {
	if (!outboxRecorder)
		throw new Error("A unit of work is active but no database is loaded.");
	return outboxRecorder(frame, job);
}

const frames = new AsyncLocalStorage<UnitOfWorkFrame>();

export function currentUnitOfWork(): UnitOfWorkFrame | undefined {
	return frames.getStore();
}

export function runInUnitOfWork<T>(
	frame: UnitOfWorkFrame,
	fn: () => Promise<T>,
): Promise<T> {
	return frames.run(frame, fn);
}

/** Module calls may not hold a transaction open; enforce that at the client. */
export function assertNoUnitOfWork(target: string): void {
	if (frames.getStore()) {
		throw new Error(
			`Module call to "${target}" inside a unit of work is not allowed. Finish the transaction first, or move the call to afterCommit().`,
		);
	}
}
