import type { PgTable } from "drizzle-orm/pg-core";
import { fail, ok } from "../api/index.ts";
import type { Guarded, InsertOf, RepositoryVerbs, RowOf } from "./index.ts";

export type FakeStore<T extends PgTable, E> = {
	readonly rows: Map<unknown, RowOf<T>>;
	/** Every stored row mapped to an entity. */
	entities(): E[];
	/** Add a row directly, bypassing constraints. Useful for arranging state. */
	seed(...rows: RowOf<T>[]): void;
};

export type FakeOptions<
	T extends PgTable,
	E,
	M extends object,
	K extends string,
	Id extends keyof RowOf<T>,
> = {
	/** Fill in what the database would default: ids, timestamps. Must produce a complete row. */
	readonly defaults: (values: InsertOf<T>) => RowOf<T>;
	/** Implementations of the repository's hand-written methods over the in-memory store. */
	readonly methods: (
		store: FakeStore<T, E> & RepositoryVerbs<T, E, K, Id>,
	) => M;
};

type Internal = {
	readonly idKey: string;
	readonly fromRow: (row: never) => unknown;
	readonly constraints: Readonly<
		Record<
			string,
			{ readonly kind: string; readonly unique?: readonly string[] }
		>
	>;
};

export function createFakeRepository<
	T extends PgTable,
	E,
	K extends string,
	M extends object,
	Id extends keyof RowOf<T>,
>(
	internal: Internal,
	options: FakeOptions<T, E, M, K, Id>,
): RepositoryVerbs<T, E, K, Id> & M {
	const rows = new Map<unknown, RowOf<T>>();
	const fromRow = internal.fromRow as (row: RowOf<T>) => E;
	const guarded = Object.keys(internal.constraints).length > 0;
	const asRecord = (row: RowOf<T>) => row as Record<string, unknown>;

	const violated = (
		candidate: RowOf<T>,
		exceptId: unknown,
	): string | undefined => {
		for (const [constraint, spec] of Object.entries(internal.constraints)) {
			if (!spec.unique || spec.unique.length === 0) continue;
			for (const [id, existing] of rows) {
				if (id === exceptId) continue;
				const same = spec.unique.every(
					(column) =>
						asRecord(existing)[column] === asRecord(candidate)[column],
				);
				if (same) return constraint;
			}
		}
		return undefined;
	};

	const guard = <V>(run: () => V): Guarded<V, K> => {
		if (!guarded) return run() as Guarded<V, K>;
		try {
			return ok(run()) as Guarded<V, K>;
		} catch (error) {
			if (error instanceof ConstraintViolation) {
				const spec = internal.constraints[error.constraint];
				if (spec) return fail(spec.kind as K, error.message) as Guarded<V, K>;
			}
			throw error;
		}
	};

	const store: FakeStore<T, E> = {
		rows,
		entities: () => [...rows.values()].map(fromRow),
		seed: (...seeded) => {
			for (const row of seeded) rows.set(asRecord(row)[internal.idKey], row);
		},
	};

	const verbs: RepositoryVerbs<T, E, K, Id> = {
		find: async (id) => {
			const row = rows.get(id);
			return row ? fromRow(row) : null;
		},
		insert: async (values) =>
			guard(() => {
				const row = options.defaults(values);
				const id = asRecord(row)[internal.idKey];
				if (rows.has(id))
					throw new ConstraintViolation(
						`${internal.idKey}_pkey`,
						"duplicate id",
					);
				const constraint = violated(row, id);
				if (constraint)
					throw new ConstraintViolation(
						constraint,
						`violates unique constraint "${constraint}"`,
					);
				rows.set(id, row);
				return fromRow(row);
			}),
		update: async (id, patch) =>
			guard(() => {
				const existing = rows.get(id);
				if (!existing) return null;
				const next = { ...existing, ...patch } as RowOf<T>;
				const constraint = violated(next, id);
				if (constraint)
					throw new ConstraintViolation(
						constraint,
						`violates unique constraint "${constraint}"`,
					);
				rows.set(id, next);
				return fromRow(next);
			}),
		delete: async (id) => rows.delete(id),
	};
	return { ...verbs, ...options.methods({ ...store, ...verbs }) };
}

class ConstraintViolation extends Error {
	constructor(
		readonly constraint: string,
		message: string,
	) {
		super(message);
	}
}
