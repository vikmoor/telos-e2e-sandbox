import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ApplicationManifest } from "@telos/compiler";

type Snapshot = {
	readonly declared: Readonly<Record<string, readonly string[]>>;
	readonly used: Readonly<Record<string, readonly string[]>>;
};

export type GapsReport = {
	readonly endpointsNeverCalled: readonly string[];
	readonly exposedNeverRequested: readonly string[];
	readonly errorKindsNeverProduced: readonly string[];
	readonly adaptersNeverConstructed: readonly string[];
	readonly repositoryMethodsNeverCalled: readonly string[];
	readonly readersNeverCalled: readonly string[];
	readonly secretsNeverRead: readonly string[];
	readonly neverLoaded: readonly string[];
};

function merge(directory: string): {
	declared: Map<string, Set<string>>;
	used: Map<string, Set<string>>;
} {
	const declared = new Map<string, Set<string>>();
	const used = new Map<string, Set<string>>();
	const into = (
		map: Map<string, Set<string>>,
		record: Readonly<Record<string, readonly string[]>>,
	) => {
		for (const [kind, keys] of Object.entries(record)) {
			const set = map.get(kind) ?? new Set<string>();
			for (const key of keys) set.add(key);
			map.set(kind, set);
		}
	};
	let files: string[] = [];
	try {
		files = readdirSync(directory).filter((name) => name.endsWith(".json"));
	} catch {
		files = [];
	}
	for (const name of files) {
		const snapshot = JSON.parse(
			readFileSync(join(directory, name), "utf8"),
		) as Snapshot;
		into(declared, snapshot.declared);
		into(used, snapshot.used);
	}
	return { declared, used };
}

const sorted = (values: Iterable<string>) => [...values].sort();

/** Return all endpoint addresses exercised via HTTP or generated clients in a coverage run. */
export function exercisedEndpoints(
	coverageDirectory: string,
): readonly string[] {
	const { used } = merge(coverageDirectory);
	const addresses = new Set<string>([
		...(used.get("endpoint.http") ?? []),
		...(used.get("endpoint.client") ?? []),
	]);
	return sorted(addresses);
}

/** Compare what tests exercised against what the application declares. */
export function computeGaps(
	manifest: ApplicationManifest,
	coverageDirectory: string,
): GapsReport {
	const { declared, used } = merge(coverageDirectory);
	const has = (kind: string, key: string) => used.get(kind)?.has(key) ?? false;

	const endpointsNeverCalled = manifest.apis
		.filter(
			(api) =>
				!has("endpoint.http", api.address) &&
				!has("endpoint.client", api.address),
		)
		.map((api) => api.address);
	const exposedNeverRequested = manifest.apis
		.filter(
			(api) =>
				api.expose &&
				!has("endpoint.http", api.address) &&
				has("endpoint.client", api.address),
		)
		.map((api) => `${api.address} (${api.method} ${api.path})`);
	const errorKindsNeverProduced = manifest.apis.flatMap((api) =>
		Object.keys(api.errors ?? {})
			.filter((kind) => !has("error", `${api.address}.${kind}`))
			.map((kind) => `${api.address}.${kind}`),
	);

	const neverLoaded: string[] = [];
	const declaredOf = (kind: string, prefix: string) =>
		sorted(declared.get(kind) ?? []).filter((key) =>
			key.startsWith(`${prefix}.`),
		);
	const adaptersNeverConstructed = manifest.ports.flatMap((port) => {
		const adapters = declaredOf("adapter", port.name);
		if (adapters.length === 0) {
			neverLoaded.push(`port ${port.name}`);
			return [];
		}
		return adapters.filter((key) => !has("adapter", key));
	});
	const repositoryMethodsNeverCalled = manifest.repositories.flatMap(
		(repository) => {
			const methods = declaredOf("repository", repository.name);
			if (methods.length === 0) {
				neverLoaded.push(`repository ${repository.name}`);
				return [];
			}
			return methods.filter((key) => !has("repository", key));
		},
	);
	const readersNeverCalled = manifest.readers.flatMap((reader) => {
		if (!declared.get("reader")?.has(reader.name)) {
			neverLoaded.push(`reader ${reader.name}`);
			return [];
		}
		return has("reader", reader.name) ? [] : [reader.name];
	});

	const secretsNeverRead = manifest.secrets
		.filter((entry) => !has("secret", entry.name))
		.map((entry) => entry.name);

	return {
		endpointsNeverCalled,
		exposedNeverRequested,
		errorKindsNeverProduced,
		adaptersNeverConstructed,
		repositoryMethodsNeverCalled,
		readersNeverCalled,
		secretsNeverRead,
		neverLoaded: sorted(neverLoaded),
	};
}

export function renderGaps(report: GapsReport): string {
	const rows: [string, readonly string[]][] = [
		["endpoints never called", report.endpointsNeverCalled],
		["exposed but never requested over HTTP", report.exposedNeverRequested],
		["error kinds never produced", report.errorKindsNeverProduced],
		["port adapters never constructed", report.adaptersNeverConstructed],
		["repository methods never called", report.repositoryMethodsNeverCalled],
		["readers never called", report.readersNeverCalled],
		["secrets never read", report.secretsNeverRead],
		["declared but never loaded by a test", report.neverLoaded],
	];
	const total = rows.reduce((sum, [, items]) => sum + items.length, 0);
	const lines = [total === 0 ? "gaps: none" : `gaps: ${total}`];
	for (const [label, items] of rows) {
		if (items.length === 0) continue;
		lines.push(`  ${label}`);
		for (const item of items) lines.push(`    ${item}`);
	}
	return lines.join("\n");
}
