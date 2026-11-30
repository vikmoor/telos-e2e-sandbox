/**
 * Dependency-free primitives that domain code may import. Nothing here knows
 * about HTTP, databases, or the runtime.
 */

/**
 * A result that names its failure modes. `ok(value)` carries the value;
 * `fail(kind)` carries one of the declared kinds. Domain invariants return
 * outcomes, use cases pass them through, and endpoints map kinds to HTTP
 * statuses through their `errors` table.
 */
export type Outcome<T, E extends string = never> =
	| { readonly ok: true; readonly value: T }
	| {
			readonly ok: false;
			readonly kind: E;
			readonly message?: string;
			readonly details?: unknown;
	  };

export function ok(): Outcome<void, never>;
export function ok<T>(value: T): Outcome<T, never>;
export function ok<T>(value?: T): Outcome<T | undefined, never> {
	return { ok: true, value };
}

export function fail<const E extends string>(
	kind: E,
	message?: string,
	details?: unknown,
): Outcome<never, E> {
	return {
		ok: false,
		kind,
		...(message === undefined ? {} : { message }),
		...(details === undefined ? {} : { details }),
	};
}

export function isOutcome(value: unknown): value is Outcome<unknown, string> {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as { ok?: unknown; value?: unknown; kind?: unknown };
	if (candidate.ok === true) return "value" in candidate;
	if (candidate.ok === false) return typeof candidate.kind === "string";
	return false;
}

/** Exhaustiveness guard for discriminated unions. */
export function assertNever(
	value: never,
	message = "Unhandled variant",
): never {
	throw new Error(`${message}: ${JSON.stringify(value)}`);
}
