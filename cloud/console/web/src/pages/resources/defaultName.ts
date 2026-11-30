/**
 * The name a new database is offered: the first name the application
 * declares that nothing here answers, or else a neutral one no database
 * here has ("Postgres", "Postgres2", …).
 */
export function defaultName(
	suggestions: readonly string[],
	taken: readonly string[],
): string {
	const declared = suggestions.find((name) => !taken.includes(name));
	if (declared) return declared;
	for (let n = 1; ; n++) {
		const name = n === 1 ? "Postgres" : `Postgres${n}`;
		if (!taken.includes(name)) return name;
	}
}
