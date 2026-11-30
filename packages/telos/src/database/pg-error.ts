export type PgError = {
	readonly code: string;
	readonly constraint?: string;
	readonly message: string;
};

/** Find the Postgres error inside a thrown value, walking `cause` chains. */
export function pgErrorOf(error: unknown): PgError | undefined {
	let current: unknown = error;
	for (
		let depth = 0;
		depth < 8 && typeof current === "object" && current !== null;
		depth++
	) {
		const candidate = current as {
			code?: unknown;
			constraint?: unknown;
			constraint_name?: unknown;
			message?: unknown;
			cause?: unknown;
		};
		if (
			typeof candidate.code === "string" &&
			/^[0-9A-Z]{5}$/u.test(candidate.code)
		) {
			const constraint = candidate.constraint ?? candidate.constraint_name;
			return {
				code: candidate.code,
				...(typeof constraint === "string" ? { constraint } : {}),
				message: typeof candidate.message === "string" ? candidate.message : "",
			};
		}
		current = candidate.cause;
	}
	return undefined;
}

function violation(error: unknown, code: string, constraint?: string): boolean {
	const pg = pgErrorOf(error);
	if (!pg || pg.code !== code) return false;
	return constraint === undefined || pg.constraint === constraint;
}

/** A unique-constraint violation (23505), optionally for one named constraint. */
export function isUniqueViolation(
	error: unknown,
	constraint?: string,
): boolean {
	return violation(error, "23505", constraint);
}

/** A foreign-key violation (23503), optionally for one named constraint. */
export function isForeignKeyViolation(
	error: unknown,
	constraint?: string,
): boolean {
	return violation(error, "23503", constraint);
}
