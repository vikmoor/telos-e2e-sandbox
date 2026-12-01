import { eq, getTableColumns } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { fail, type Outcome, ok } from "../api/index.ts";
import { pgErrorOf } from "../database/pg-error.ts";
import {
	declareCoverage,
	recordCoverage,
} from "../internal/runtime/coverage.ts";
import { traceStoryboardStep } from "../internal/runtime/storyboard.ts";
import { createFakeRepository, type FakeOptions } from "./fake.ts";

/** Any `database()` handle, regardless of its schema type. */
export type AnyDatabase = {
	readonly kind: "database";
	readonly name: string;
	unitOfWork<T>(fn: () => Promise<T>): Promise<T>;
};

export type RowOf<T extends PgTable> = T["$inferSelect"];
export type InsertOf<T extends PgTable> = T["$inferInsert"];

/** A constraint mapped to a failure kind, optionally naming the columns it covers so fakes can enforce it. */
export type ConstraintSpec =
	| string
	| { readonly kind: string; readonly unique?: readonly string[] };
export type ConstraintKinds<C> = C[keyof C] extends infer S
	? S extends string
		? S
		: S extends { readonly kind: infer K extends string }
			? K
			: never
	: never;

/** When no constraint can fail, methods return the value directly; otherwise an Outcome. */
export type Guarded<V, K extends string> = [K] extends [never]
	? V
	: Outcome<V, K>;

export type QueryHelpers<T extends PgTable, E, K extends string> = {
	readonly table: T;
	/** Map every row of a query to entities. */
	rows(query: PromiseLike<RowOf<T>[]>): Promise<E[]>;
	/** Map the first row of a query to an entity, or null. */
	one(query: PromiseLike<RowOf<T>[]>): Promise<E | null>;
	/** Run a write; a declared constraint violation becomes `fail(kind)` instead of a throw. */
	guard<V>(run: () => Promise<V>): Promise<Guarded<V, K>>;
};

export type RepositoryOptions<
	T extends PgTable,
	E,
	C extends Readonly<Record<string, ConstraintSpec>>,
	M extends object,
	Id extends keyof RowOf<T>,
> = {
	readonly database: AnyDatabase;
	readonly table: T;
	/** Column that identifies a row. Defaults to `id`. */
	readonly id?: Id;
	readonly entity: { readonly fromRow: (row: RowOf<T>) => E };
	/** Postgres constraint name to failure kind. */
	readonly constraints?: C;
	/** Hand-written queries in Drizzle, mapped through the helpers. */
	readonly methods?: (
		q: QueryHelpers<T, E, ConstraintKinds<C>> &
			RepositoryVerbs<T, E, ConstraintKinds<C>, Id>,
	) => M;
};

export type RepositoryVerbs<
	T extends PgTable,
	E,
	K extends string,
	Id extends keyof RowOf<T>,
> = {
	find(id: RowOf<T>[Id]): Promise<E | null>;
	insert(values: InsertOf<T>): Promise<Guarded<E, K>>;
	update(
		id: RowOf<T>[Id],
		patch: Partial<InsertOf<T>>,
	): Promise<Guarded<E | null, K>>;
	delete(id: RowOf<T>[Id]): Promise<boolean>;
};

export type Repository<
	T extends PgTable,
	E,
	K extends string,
	M extends object,
	Id extends keyof RowOf<T>,
> = RepositoryVerbs<T, E, K, Id> &
	M & {
		readonly kind: "repository";
		readonly name: string;
		readonly table: T;
		/** An in-memory implementation of the same interface for unit tests. */
		fake(
			options: FakeOptions<T, E, M, K, Id>,
		): RepositoryVerbs<T, E, K, Id> & M;
	};

function normalizeConstraints(
	constraints: Readonly<Record<string, ConstraintSpec>> | undefined,
): Readonly<
	Record<string, { readonly kind: string; readonly unique?: readonly string[] }>
> {
	return Object.fromEntries(
		Object.entries(constraints ?? {}).map(([name, spec]) => [
			name,
			typeof spec === "string" ? { kind: spec } : spec,
		]),
	);
}

/**
 * Declare a repository over one table: typed `find`, `insert`, `update`, and
 * `delete`, entity mapping, declared constraints that surface as `fail()`
 * outcomes, and hand-written methods in Drizzle. Every call joins the
 * enclosing unit of work automatically.
 */
export function repository<
	T extends PgTable,
	E,
	const C extends Readonly<Record<string, ConstraintSpec>> = Record<
		never,
		never
	>,
	M extends object = Record<never, never>,
	Id extends keyof RowOf<T> = "id" extends keyof RowOf<T> ? "id" : never,
>(
	name: string,
	options: RepositoryOptions<T, E, C, M, Id>,
): Repository<T, E, ConstraintKinds<C>, M, Id> {
	type K = ConstraintKinds<C>;
	if (!/^[A-Z][A-Za-z0-9]*$/u.test(name)) {
		throw new Error(
			`Repository name "${name}" must be PascalCase (e.g. "Notes").`,
		);
	}
	const { database: db, table } = options;
	const idKey = (options.id ?? "id") as string;
	const columns = getTableColumns(table) as Record<string, unknown>;
	const idColumn = columns[idKey];
	if (!idColumn) {
		throw new Error(
			`Repository "${name}" id column "${idKey}" does not exist on the table.`,
		);
	}
	const constraints = normalizeConstraints(options.constraints);
	const guarded = Object.keys(constraints).length > 0;
	const { fromRow } = options.entity;

	const guard = async <V>(run: () => Promise<V>): Promise<Guarded<V, K>> => {
		if (!guarded) return (await run()) as Guarded<V, K>;
		try {
			return ok(await run()) as Guarded<V, K>;
		} catch (error) {
			const pg = pgErrorOf(error);
			const spec = pg?.constraint ? constraints[pg.constraint] : undefined;
			if (spec) return fail(spec.kind as K, pg?.message) as Guarded<V, K>;
			throw error;
		}
	};

	const helpers: QueryHelpers<T, E, K> = {
		table,
		rows: async (query) => (await query).map(fromRow),
		one: async (query) => {
			const [row] = await query;
			return row ? fromRow(row) : null;
		},
		guard,
	};

	// biome-ignore lint/suspicious/noExplicitAny: Drizzle's generic column type is not expressible here
	const idExpression = (value: unknown) => eq(idColumn as any, value);
	// biome-ignore lint/suspicious/noExplicitAny: the handle is typed per declaration; verbs are generic
	const anyDb = db as any;

	const verbs: RepositoryVerbs<T, E, K, Id> = {
		find: (id) =>
			helpers.one(anyDb.select().from(table).where(idExpression(id))),
		insert: (values) =>
			guard(async () => {
				const [row] = await anyDb.insert(table).values(values).returning();
				if (!row)
					throw new Error(`Repository "${name}" insert returned no row.`);
				return fromRow(row);
			}),
		update: (id, patch) =>
			guard(async () =>
				helpers.one(
					anyDb.update(table).set(patch).where(idExpression(id)).returning(),
				),
			),
		delete: async (id) => {
			const deleted = await anyDb
				.delete(table)
				.where(idExpression(id))
				.returning({ id: idColumn });
			return deleted.length > 0;
		},
	};
	const methods = options.methods?.({ ...helpers, ...verbs }) ?? ({} as M);
	const instrumented = Object.fromEntries(
		Object.entries({ ...verbs, ...methods }).map(([method, implementation]) => {
			declareCoverage("repository", `${name}.${method}`);
			if (typeof implementation !== "function") return [method, implementation];
			return [
				method,
				(...args: unknown[]) => {
					recordCoverage("repository", `${name}.${method}`);
					return traceStoryboardStep(
						{
							kind: "repository",
							target: name,
							method,
							...(args.length > 0
								? { input: args.length === 1 ? args[0] : args }
								: {}),
						},
						() => (implementation as (...inner: unknown[]) => unknown)(...args),
						(result) => {
							if (
								typeof result === "object" &&
								result !== null &&
								(result as { ok?: unknown }).ok === false &&
								typeof (result as { kind?: unknown }).kind === "string"
							) {
								return {
									status: "rejected",
									error: { code: (result as { kind: string }).kind },
								};
							}
							return { status: "ok" };
						},
					);
				},
			];
		}),
	);
	const repo = {
		kind: "repository" as const,
		name,
		table,
		...instrumented,
		fake: (fakeOptions: FakeOptions<T, E, M, K, Id>) =>
			createFakeRepository<T, E, K, M, Id>(
				{ idKey, fromRow, constraints },
				fakeOptions,
			),
	};
	return repo as Repository<T, E, K, M, Id>;
}
