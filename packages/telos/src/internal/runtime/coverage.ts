import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Declaration coverage. While TELOS_COVERAGE_DIR is set (telos test does
 * this), the runtime records which declarations tests exercised and which
 * were declared by modules the tests loaded, then writes both sets when the
 * worker exits. The CLI merges every worker's file against the catalog.
 */
export type CoverageKind =
	| "endpoint.http"
	| "endpoint.client"
	| "error"
	| "adapter"
	| "repository"
	| "reader"
	| "secret";

export type CoverageSnapshot = {
	readonly declared: Readonly<Record<string, readonly string[]>>;
	readonly used: Readonly<Record<string, readonly string[]>>;
};

const directory = process.env.TELOS_COVERAGE_DIR;
const declared = new Map<string, Set<string>>();
const used = new Map<string, Set<string>>();

function add(map: Map<string, Set<string>>, kind: string, key: string): void {
	let set = map.get(kind);
	if (!set) {
		set = new Set();
		map.set(kind, set);
	}
	set.add(key);
}

export const coverageEnabled = directory !== undefined;

export function declareCoverage(kind: CoverageKind, key: string): void {
	if (coverageEnabled) add(declared, kind, key);
}

export function recordCoverage(kind: CoverageKind, key: string): void {
	if (coverageEnabled) add(used, kind, key);
}

export function coverageSnapshot(): CoverageSnapshot {
	const toRecord = (map: Map<string, Set<string>>) =>
		Object.fromEntries(
			[...map].map(([kind, keys]) => [kind, [...keys].sort()]),
		);
	return { declared: toRecord(declared), used: toRecord(used) };
}

/**
 * Write this worker's cumulative snapshot. Called by the test fixtures on
 * dispose because test runners often terminate workers without running exit
 * handlers; the exit hook below is only a fallback.
 */
export function flushCoverage(): void {
	if (!directory) return;
	try {
		mkdirSync(directory, { recursive: true });
		writeFileSync(
			join(directory, `${process.pid}.json`),
			JSON.stringify(coverageSnapshot()),
		);
	} catch {
		// Coverage is best-effort; never fail a test run over it.
	}
}

if (directory) process.on("exit", flushCoverage);
