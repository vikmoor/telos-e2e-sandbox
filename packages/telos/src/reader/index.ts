import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { Database } from "../database/index.ts";
import {
	declareCoverage,
	recordCoverage,
} from "../internal/runtime/coverage.ts";
import { runtimeSpan } from "../trace/index.ts";

/** The read-only face of a database handle: no insert, update, delete, or raw execute. */
export type ReadOnlyDatabase<Schema extends Record<string, unknown>> = Pick<
	PgDatabase<PgQueryResultHKT, Schema>,
	"select" | "selectDistinct" | "selectDistinctOn" | "query" | "$count" | "with"
>;

export type ReaderHelpers<Schema extends Record<string, unknown>> = {
	readonly db: ReadOnlyDatabase<Schema>;
	/** Map every row of a select to the reader's shape. */
	rows<Row, Out>(
		select: PromiseLike<Row[]>,
		map: (row: Row) => Out,
	): Promise<Out[]>;
	/** Map the first row of a select, or null. */
	one<Row, Out>(
		select: PromiseLike<Row[]>,
		map: (row: Row) => Out,
	): Promise<Out | null>;
};

// biome-ignore lint/suspicious/noExplicitAny: a reader may take any arguments
export type AnyReaderFunction = (...args: any[]) => Promise<unknown>;

export type Reader<F extends AnyReaderFunction> = F & {
	readonly kind: "reader";
	readonly name: string;
	/** Substitute an implementation with the same signature, for unit tests. */
	fake(implementation: F): F;
};

/**
 * Declare read-only database access that returns a use-case-specific projection. Export it from a `*.reader.ts` file beside
 * the feature that asks it, or under `database/readers/` when shared.
 * Readers cannot write, by type, and join the enclosing unit of work.
 */
export function reader<
	const Name extends string,
	DbName extends string,
	Schema extends Record<string, unknown>,
	Args extends unknown[],
	Result,
>(
	name: Name,
	database: Database<DbName, Schema>,
	read: (helpers: ReaderHelpers<Schema>, ...args: Args) => Promise<Result>,
): Reader<(...args: Args) => Promise<Result>> {
	if (!/^[A-Z][A-Za-z0-9]*$/u.test(name)) {
		throw new Error(
			`Reader name "${name}" must be PascalCase (e.g. "ListOrders").`,
		);
	}
	const helpers: ReaderHelpers<Schema> = {
		db: database,
		rows: async (select, map) => (await select).map(map),
		one: async (select, map) => {
			const [row] = await select;
			return row === undefined ? null : map(row);
		},
	};
	declareCoverage("reader", name);
	const run = (...args: Args) => {
		recordCoverage("reader", name);
		return runtimeSpan("reader", name, () => read(helpers, ...args), {
			database: database.name,
		});
	};
	for (const [key, value] of Object.entries({
		kind: "reader",
		name,
		fake: (implementation: typeof run) => implementation,
	})) {
		Object.defineProperty(run, key, {
			value,
			enumerable: false,
			configurable: true,
		});
	}
	return run as Reader<typeof run>;
}
