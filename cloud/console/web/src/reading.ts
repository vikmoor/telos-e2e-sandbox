/** Two readings that say the same thing: a page keeps the one it has, so nothing redraws for it. */
export function sameReading(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	try {
		return JSON.stringify(a) === JSON.stringify(b);
	} catch {
		return false;
	}
}
