import { randomUUID } from "node:crypto";
import { getTableName, is, ne, sql, Table } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { emailSubmissions } from "../email/schema.ts";
import { deliveryRecords, eventRecords } from "../events/schema.ts";
import { assertWritable } from "../internal/runtime/effects.ts";
import { createLazyHandle } from "../internal/runtime/handle.ts";
import { logger, resolveResource } from "../internal/runtime/index.ts";
import {
	JOBS_RESOURCE,
	type JobSubmitter,
} from "../internal/runtime/invoke.ts";
import { traceStoryboardStep } from "../internal/runtime/storyboard.ts";
import {
	type AfterCommitCallback,
	currentUnitOfWork,
	runInUnitOfWork,
	setOutboxRecorder,
	type UnitOfWorkFrame,
} from "../internal/runtime/transaction.ts";
import { traceparent } from "../trace/index.ts";
import {
	type IdempotencyConflict,
	type IdempotencyOptions,
	idempotencyRequests,
	idempotent,
} from "./idempotency.ts";
import {
	EVENT_OUTBOX_OPERATION,
	outboxEntries,
	relayOutbox,
} from "./outbox.ts";
import { pgErrorOf } from "./pg-error.ts";

export type { IdempotencyConflict, IdempotencyOptions } from "./idempotency.ts";

export {
	isForeignKeyViolation,
	isUniqueViolation,
	pgErrorOf,
} from "./pg-error.ts";

export type DatabaseOptions<Schema extends Record<string, unknown>> = {
	/** Directory of ordered `*.sql` migrations, relative to the declaring file. Defaults to `./migrations`. */
	readonly migrations?: string;
	/** Include the framework ledger in this database’s generated migrations. */
	readonly idempotency?: boolean;
	/**
	 * Include the framework outbox in this database's generated migrations, so
	 * `.enqueue()` inside a unit of work commits with the data.
	 */
	readonly outbox?: boolean;
	/** Include topic storage and its transactional outbox in generated migrations. */
	readonly events?: boolean;
	/** Drizzle schema, enabling the relational `db.query.*` API. */
	readonly schema?: Schema;
};

export const DATABASE_META: unique symbol = Symbol.for("telos.database");

export type DatabaseMeta = {
	readonly name: string;
	readonly schema: Record<string, unknown> | undefined;
};

type Drizzled<Schema extends Record<string, unknown>> = PgDatabase<
	PgQueryResultHKT,
	Schema
>;

export type Database<
	Name extends string = string,
	Schema extends Record<string, unknown> = Record<string, never>,
> = Drizzled<Schema> & {
	readonly kind: "database";
	readonly name: Name;
	readonly [DATABASE_META]: DatabaseMeta;
	/**
	 * Run `fn` in one transaction. Every call through this handle inside `fn`
	 * uses that transaction; nothing is threaded. A nested call joins the open
	 * transaction. A throw rolls back, and so does a returned `fail()` outcome,
	 * which is still returned to the caller. Any other returned value commits.
	 * Callbacks queued with `afterCommit()` run once the outermost unit of
	 * work commits.
	 */
	unitOfWork: UnitOfWork;
	/**
	 * Isolate part of an active unit of work. Throws and returned fail() values
	 * roll back this savepoint, including its afterCommit callbacks. Await
	 * savepoints sequentially; nested savepoints are supported.
	 */
	savepoint<T>(fn: () => Promise<T>): Promise<T>;
};

/** Idempotent calls require database opt-in and an outermost transaction.
 * Inputs and successful results must be JSON values; failures do not consume keys.
 * Operation/key records persist until explicitly removed by the application.
 */
export interface UnitOfWork {
	<T>(fn: () => Promise<T>): Promise<T>;
	<T>(
		options: IdempotencyOptions,
		fn: () => Promise<T>,
	): Promise<T | IdempotencyConflict>;
}

export function databaseResourceKey(name: string): string {
	return `database:${name}`;
}

function activeConnection(key: string): object {
	const frame = currentUnitOfWork();
	if (frame?.activeSavepoint)
		throw new Error(
			"Await the active savepoint before using the enclosing transaction.",
		);
	if (frame?.savepointDatabase && frame.savepointDatabase !== key)
		throw new Error("A savepoint cannot access another database.");
	return (
		(frame?.transactions.get(key) as object | undefined) ??
		resolveResource<object>(key)
	);
}

async function runAfterCommit(frame: UnitOfWorkFrame): Promise<void> {
	for (const callback of frame.afterCommit) {
		try {
			await callback();
		} catch (error) {
			logger.error({ err: error }, "afterCommit callback failed");
		}
	}
}

/** Thrown inside a transaction to roll it back while still returning the outcome. */
class RollbackWithOutcome {
	constructor(readonly outcome: unknown) {}
}

function isFailure(value: unknown): boolean {
	return (
		typeof value === "object" &&
		value !== null &&
		(value as { ok?: unknown }).ok === false &&
		typeof (value as { kind?: unknown }).kind === "string"
	);
}

/** Run `body` in a transaction on `base`; a returned failure outcome rolls back and is returned. */
async function transact<T>(
	base: Drizzled<Record<string, never>>,
	body: (tx: unknown) => Promise<T>,
): Promise<T> {
	try {
		return await base.transaction(async (tx) => {
			const result = await body(tx);
			if (isFailure(result)) throw new RollbackWithOutcome(result);
			// PostgreSQL accepts COMMIT on an aborted transaction as ROLLBACK.
			// A statement before commit/release makes that state an explicit error.
			try {
				await tx.execute(sql`select 1`);
			} catch (error) {
				if (pgErrorOf(error)?.code === "25P02")
					throw new Error(
						"The transaction is aborted. Isolate recoverable SQL errors with database.savepoint().",
						{ cause: error },
					);
				throw error;
			}
			return result;
		});
	} catch (error) {
		if (error instanceof RollbackWithOutcome) return error.outcome as T;
		throw error;
	}
}

function unitOfWorkFor(key: string, name: string, enabled: boolean) {
	const run = async <T>(
		fn: () => Promise<T>,
		idempotencyKey?: string,
	): Promise<T> => {
		const frame = currentUnitOfWork();
		if (frame?.activeSavepoint)
			throw new Error(
				"Await the active savepoint before joining the enclosing transaction.",
			);
		if (frame?.savepointDatabase && frame.savepointDatabase !== key)
			throw new Error(
				"A savepoint cannot open a unit of work on another database.",
			);
		if (frame?.transactions.has(key)) return fn();
		const base = resolveResource<Drizzled<Record<string, never>>>(key);
		if (frame) {
			return transact(base, async (tx) => {
				frame.transactions.set(key, tx);
				try {
					return await fn();
				} finally {
					frame.transactions.delete(key);
				}
			});
		}
		return traceStoryboardStep(
			{
				kind: "transaction",
				target: name,
				...(idempotencyKey !== undefined ? { meta: { idempotencyKey } } : {}),
			},
			async () => {
				const created: UnitOfWorkFrame = {
					transactions: new Map(),
					afterCommit: [],
				};
				const result = await runInUnitOfWork(created, () =>
					transact(base, async (tx) => {
						created.transactions.set(key, tx);
						return fn();
					}),
				);
				if (!isFailure(result)) await runAfterCommit(created);
				return result;
			},
			(result) =>
				isFailure(result)
					? {
							status: "rolled_back",
							error: {
								code: String((result as { kind?: unknown }).kind ?? "failure"),
							},
							omitOutput: true,
						}
					: { status: "committed", omitOutput: true },
			"rolled_back",
		);
	};
	const invoke = async <T>(
		options: IdempotencyOptions | (() => Promise<T>),
		body?: () => Promise<T>,
	): Promise<T | IdempotencyConflict> => {
		if (typeof options === "function") return run(options);
		assertWritable("record idempotent operations");
		if (!enabled)
			throw new Error(
				"Enable idempotency on this database and generate its migration first",
			);
		if (currentUnitOfWork())
			throw new Error(
				"An idempotent unit of work must be the outermost transaction",
			);
		if (!body)
			throw new Error("An idempotent unit of work requires a callback");
		return run(
			() =>
				idempotent(
					activeConnection(key) as Drizzled<Record<string, never>>,
					options,
					body,
				),
			options.idempotency.key,
		);
	};
	return invoke as UnitOfWork;
}

function savepointFor(key: string) {
	return async <T>(fn: () => Promise<T>): Promise<T> => {
		const parent = currentUnitOfWork();
		const transaction = parent?.transactions.get(key);
		if (!parent || !transaction)
			throw new Error(
				"database.savepoint() requires an active unitOfWork on the same database.",
			);
		if (parent.savepointDatabase && parent.savepointDatabase !== key)
			throw new Error("Nested savepoints must use the same database.");
		if (parent.activeSavepoint)
			throw new Error(
				"Await savepoints sequentially; concurrent savepoints on one transaction are not supported.",
			);
		const child: UnitOfWorkFrame = {
			transactions: new Map(parent.transactions),
			afterCommit: [],
			savepointDatabase: key,
		};
		parent.activeSavepoint = true;
		try {
			const result = await transact(
				transaction as Drizzled<Record<string, never>>,
				(tx) => {
					child.transactions.set(key, tx);
					return runInUnitOfWork(child, fn);
				},
			);
			if (!isFailure(result)) parent.afterCommit.push(...child.afterCommit);
			return result;
		} finally {
			parent.activeSavepoint = false;
		}
	};
}

/** Resource keys of databases declared with `outbox: true`. */
const outboxDatabases = new Set<string>();

async function relayDatabase(key: string): Promise<number> {
	let db: Drizzled<Record<string, never>>;
	let jobs: JobSubmitter;
	try {
		db = resolveResource(key);
		jobs = resolveResource(JOBS_RESOURCE);
	} catch {
		// Not bound in this process (a repository test, say): nothing to relay to or from.
		return 0;
	}
	return relayOutbox(
		db,
		(entries) =>
			jobs.accept(
				entries.map((entry) => ({
					...entry,
					input: entry.input.value,
					traceparent: entry.input.traceparent,
				})),
			),
		ne(outboxEntries.operation, EVENT_OUTBOX_OPERATION),
	);
}

/** Move every committed outbox entry to the job queue. The job worker calls this before it drains. */
export async function relayOutboxes(): Promise<number> {
	let moved = 0;
	for (const key of outboxDatabases) moved += await relayDatabase(key);
	return moved;
}

setOutboxRecorder(async (frame, job) => {
	if (frame.activeSavepoint)
		throw new Error(
			"Await the active savepoint before enqueueing in the enclosing transaction.",
		);
	const key = [...frame.transactions.keys()].find(
		(candidate) =>
			outboxDatabases.has(candidate) &&
			(job.databaseKey === undefined || candidate === job.databaseKey),
	);
	if (!key)
		throw new Error(
			`${job.operation}.enqueue() inside a unit of work needs \`outbox: true\` on that database, so the job commits with the data. Otherwise enqueue after the unit of work.`,
		);
	const id = job.id ?? randomUUID();
	await (frame.transactions.get(key) as Drizzled<Record<string, never>>)
		.insert(outboxEntries)
		.values({
			id,
			operation: job.operation,
			input: { value: job.input, traceparent: traceparent() },
			submissionKey: job.key ?? null,
			fingerprint: job.fingerprint,
			maxAttempts: job.maxAttempts,
			createdAt: Date.now(),
		});
	if (!frame.relayQueued?.has(key)) {
		frame.relayQueued ??= new Set();
		frame.relayQueued.add(key);
		// Deliver promptly; if this is lost, the worker's next drain delivers it.
		frame.afterCommit.push(async () => {
			await relayDatabase(key);
		});
	}
	return { id, operation: job.operation };
});

/**
 * Declare a Postgres database. Export it and register it in a module's
 * `databases` array. The host binds a connection before your code runs.
 * The returned handle is a Drizzle database whose connection resolves lazily,
 * and inside `unitOfWork` resolves to the open transaction.
 */
export function database<
	const Name extends string,
	Schema extends Record<string, unknown> = Record<string, never>,
>(name: Name, options: DatabaseOptions<Schema> = {}): Database<Name, Schema> {
	if (!/^[A-Z][A-Za-z0-9]*$/u.test(name)) {
		throw new Error(
			`Database name "${name}" must be PascalCase (e.g. "Notes").`,
		);
	}
	if (options.migrations !== undefined && !options.migrations) {
		throw new Error(`Database "${name}" must declare a migrations directory.`);
	}
	const outbox = options.outbox || options.events;
	const frameworkSchema = {
		...(options.idempotency ? { telosIdempotency: idempotencyRequests } : {}),
		...(outbox ? { telosOutbox: outboxEntries } : {}),
		...(options.outbox ? { telosEmailSubmissions: emailSubmissions } : {}),
		...(options.events
			? { telosEvents: eventRecords, telosEventDeliveries: deliveryRecords }
			: {}),
	};
	if (options.schema) {
		for (const [name, table] of Object.entries(frameworkSchema)) {
			if (
				name in options.schema ||
				Object.values(options.schema).some(
					(value) =>
						is(value, Table) && getTableName(value) === getTableName(table),
				)
			)
				throw new Error(
					`${getTableName(table)} and ${name} are reserved for the framework`,
				);
		}
	}
	const key = databaseResourceKey(name);
	if (outbox) outboxDatabases.add(key);
	return createLazyHandle<
		Drizzled<Schema>,
		{
			kind: "database";
			name: Name;
			[DATABASE_META]: DatabaseMeta;
			unitOfWork: UnitOfWork;
			savepoint: Database<Name, Schema>["savepoint"];
		}
	>(
		key,
		{
			kind: "database",
			name,
			[DATABASE_META]: {
				name,
				schema:
					options.idempotency || outbox
						? { ...options.schema, ...frameworkSchema }
						: options.schema,
			},
			unitOfWork: unitOfWorkFor(key, name, options.idempotency === true),
			savepoint: savepointFor(key),
		},
		activeConnection,
		(property) => {
			if (
				[
					"insert",
					"update",
					"delete",
					"execute",
					"refreshMaterializedView",
				].includes(String(property))
			)
				assertWritable(`call database.${String(property)}()`);
		},
	);
}

/**
 * Run `callback` after the enclosing unit of work commits, and never if it
 * rolls back. Outside a unit of work the callback runs immediately. Failures
 * are logged, not thrown: the data is already committed.
 *
 * Best effort, at most once: the callback lives in this process, so a crash
 * after the commit loses it, and an idempotent replay does not run it again.
 * Use it for effects you can afford to lose. For an effect that must happen,
 * `.enqueue()` a background command inside the unit of work instead; with
 * `outbox: true` on the database the job commits with the data.
 */
export async function afterCommit(
	callback: AfterCommitCallback,
): Promise<void> {
	assertWritable("schedule afterCommit effects");
	const frame = currentUnitOfWork();
	if (frame) {
		frame.afterCommit.push(callback);
		return;
	}
	await callback();
}
