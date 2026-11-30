import { and, eq } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { jsonb, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import { fail, type Outcome } from "../support/index.ts";

/** Reserved framework table; included in opted-in databases' migration schemas. */
export const idempotencyRequests = pgTable(
	"telos_idempotency",
	{
		operation: text("operation").notNull(),
		key: text("request_key").notNull(),
		input: jsonb("input").notNull(),
		result: jsonb("result"),
	},
	(table) => [primaryKey({ columns: [table.operation, table.key] })],
);

export type IdempotencyOptions = {
	readonly idempotency: {
		/** Stable business operation identifier, independent of delivery. */
		readonly operation: string;
		readonly key: string;
		/** JSON input that determines whether this is the same business action. */
		readonly input: unknown;
	};
};
export type IdempotencyConflict = Extract<
	Outcome<never, "idempotencyConflict">,
	{ ok: false }
>;

/** Strict JSON with sorted object keys; no silent loss or Date/class conversion. */
export function stableJson(
	value: unknown,
	ancestors = new Set<object>(),
): string {
	if (value === null || typeof value === "string" || typeof value === "boolean")
		return JSON.stringify(value);
	if (typeof value === "number" && Number.isFinite(value))
		return JSON.stringify(value);
	if (typeof value !== "object" || value === null || ancestors.has(value))
		throw new Error(
			"Idempotency input and successful results must be finite, acyclic JSON values",
		);
	const prototype = Object.getPrototypeOf(value);
	if (
		!Array.isArray(value) &&
		prototype !== Object.prototype &&
		prototype !== null
	)
		throw new Error(
			"Idempotency does not support class instances; return JSON values",
		);
	if (Object.getOwnPropertySymbols(value).length)
		throw new Error("Idempotency does not support symbol properties");
	ancestors.add(value);
	try {
		if (Array.isArray(value))
			return `[${Array.from(value, (item) => stableJson(item, ancestors)).join(",")}]`;
		return `{${Object.keys(value)
			.sort()
			.map(
				(key) =>
					`${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key], ancestors)}`,
			)
			.join(",")}}`;
	} finally {
		ancestors.delete(value);
	}
}

export async function idempotent<T>(
	db: PgDatabase<PgQueryResultHKT>,
	options: IdempotencyOptions,
	body: () => Promise<T>,
): Promise<T | IdempotencyConflict> {
	const { operation, key, input } = options.idempotency;
	if (!operation.trim() || !key.trim())
		throw new Error("Idempotency operation and key must not be empty");
	const payload = stableJson(input);
	const condition = and(
		eq(idempotencyRequests.operation, operation),
		eq(idempotencyRequests.key, key),
	);
	const [claimed] = await db
		.insert(idempotencyRequests)
		.values({ operation, key, input: JSON.parse(payload) })
		.onConflictDoNothing()
		.returning();
	if (!claimed) {
		const [existing] = await db
			.select()
			.from(idempotencyRequests)
			.where(condition);
		if (!existing)
			throw new Error("Idempotency request vanished before replay");
		if (stableJson(existing.input) !== payload)
			return fail(
				"idempotencyConflict",
				"Request key already identifies different input",
			) as IdempotencyConflict;
		// Envelope distinguishes a successful null result from an unfinished request.
		if (!existing.result)
			throw new Error("Idempotency request was committed without a result");
		return (existing.result as { value: T }).value;
	}
	const result = await body();
	if (
		typeof result === "object" &&
		result !== null &&
		"ok" in result &&
		result.ok === false &&
		"kind" in result &&
		typeof result.kind === "string"
	)
		return result;
	const serialized = stableJson(result);
	await db
		.update(idempotencyRequests)
		.set({ result: { value: JSON.parse(serialized) } })
		.where(condition);
	return JSON.parse(serialized) as T;
}
