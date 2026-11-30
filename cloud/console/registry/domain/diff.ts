import { type Catalog, normalizeCatalog } from "./catalog.ts";

/** One leaf-level difference between two catalogs. */
export type CatalogChange = {
	readonly kind: "added" | "removed" | "changed";
	readonly path: string;
	readonly before?: string;
	readonly after?: string;
};

function flatten(
	value: unknown,
	path = "",
	out: Map<string, string> = new Map(),
): Map<string, string> {
	if (Array.isArray(value)) {
		for (const [index, item] of value.entries())
			flatten(item, `${path}[${index}]`, out);
	} else if (value && typeof value === "object") {
		for (const [key, item] of Object.entries(value))
			flatten(item, path ? `${path}.${key}` : key, out);
	} else {
		out.set(path, JSON.stringify(value));
	}
	return out;
}

/** A stored catalog in today's shape, so a rename in the model is not reported as a change in the application. */
function current(value: unknown): unknown {
	return value && typeof value === "object" && "application" in value
		? normalizeCatalog(value as Catalog)
		: value;
}

/**
 * Leaf-level differences between two catalogs, ignoring the fingerprints that
 * summarize them, sorted by path so the order does not depend on how the
 * documents were stored. The same comparison `telos catalog --check` prints.
 */
export function diffCatalogs(before: unknown, after: unknown): CatalogChange[] {
	const previous = flatten(current(before));
	const next = flatten(current(after));
	const changes: CatalogChange[] = [];
	for (const [path, value] of next) {
		if (path.endsWith("fingerprint")) continue;
		const old = previous.get(path);
		if (old === undefined) changes.push({ kind: "added", path, after: value });
		else if (old !== value)
			changes.push({ kind: "changed", path, before: old, after: value });
	}
	for (const [path, value] of previous) {
		if (path.endsWith("fingerprint")) continue;
		if (!next.has(path)) changes.push({ kind: "removed", path, before: value });
	}
	return changes.sort((a, b) =>
		a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
	);
}

/**
 * Semantic diff of provisioned infrastructure resources (databases, secrets, web apps,
 * and deployment runtimes) matched by name rather than array index, so adding a new
 * database or secret never creates cascading index-shift noise.
 */
export function diffProvisionedResources(
	before: unknown,
	after: unknown,
): CatalogChange[] {
	const prev =
		before && typeof before === "object" && "application" in before
			? normalizeCatalog(before as Catalog)
			: undefined;
	const next =
		after && typeof after === "object" && "application" in after
			? normalizeCatalog(after as Catalog)
			: undefined;
	if (!next) return [];
	const changes: CatalogChange[] = [];

	// 1. Databases (added, removed, or existing databases gaining/changing migrations).
	const prevDbs = new Map((prev?.databases ?? []).map((d) => [d.name, d]));
	const nextDbs = new Map((next.databases ?? []).map((d) => [d.name, d]));
	for (const [name, db] of nextDbs) {
		const old = prevDbs.get(name);
		if (!old) {
			const parts = [
				...(db.module ? [`module: ${db.module}`] : []),
				db.migrations.length > 0
					? `${db.migrations.length} migration${db.migrations.length === 1 ? "" : "s"} (${db.migrations.join(", ")})`
					: "no migrations yet",
			];
			changes.push({
				kind: "added",
				path: `Database: ${name}`,
				after: parts.join(" · "),
			});
		} else {
			const oldMigs = new Set(old.migrations ?? []);
			const newMigs = new Set(db.migrations ?? []);
			const addedMigs = (db.migrations ?? []).filter((m) => !oldMigs.has(m));
			const removedMigs = (old.migrations ?? []).filter((m) => !newMigs.has(m));
			if (addedMigs.length > 0 || removedMigs.length > 0) {
				const parts: string[] = [];
				if (addedMigs.length > 0) {
					parts.push(
						`+${addedMigs.length} migration${addedMigs.length === 1 ? "" : "s"} (${addedMigs.join(", ")})`,
					);
				}
				if (removedMigs.length > 0) {
					parts.push(
						`-${removedMigs.length} migration${removedMigs.length === 1 ? "" : "s"} (${removedMigs.join(", ")})`,
					);
				}
				changes.push({
					kind: "changed",
					path: `Database: ${name}`,
					after: parts.join(" · "),
				});
			} else if (
				old.fingerprint &&
				db.fingerprint &&
				old.fingerprint !== db.fingerprint
			) {
				changes.push({
					kind: "changed",
					path: `Database: ${name}`,
					after: "Migration SQL edited",
				});
			}
		}
	}
	for (const [name, db] of prevDbs) {
		if (!nextDbs.has(name)) {
			changes.push({
				kind: "removed",
				path: `Database: ${name}`,
				before: db.module ? `module: ${db.module}` : name,
			});
		}
	}

	// 2. Secrets (added or removed).
	const prevSecrets = new Set(prev?.secrets ?? []);
	const nextSecrets = new Set(next.secrets ?? []);
	const secretOwners = new Map<string, string[]>();
	for (const mod of next.modules ?? []) {
		for (const s of mod.secrets ?? []) {
			const list = secretOwners.get(s) ?? [];
			list.push(mod.name);
			secretOwners.set(s, list);
		}
	}
	for (const s of [...nextSecrets].sort()) {
		if (!prevSecrets.has(s)) {
			const owners = secretOwners.get(s);
			changes.push({
				kind: "added",
				path: `Secret: ${s}`,
				after:
					owners && owners.length > 0
						? `Required by ${owners.join(", ")}`
						: "Required by application",
			});
		}
	}
	for (const s of [...prevSecrets].sort()) {
		if (!nextSecrets.has(s)) {
			changes.push({ kind: "removed", path: `Secret: ${s}`, before: s });
		}
	}

	// 3. Web apps (added, removed, or API target changed).
	const prevApps = new Map((prev?.webApps ?? []).map((w) => [w.name, w]));
	const nextApps = new Map((next.webApps ?? []).map((w) => [w.name, w]));
	for (const [name, app] of nextApps) {
		const old = prevApps.get(name);
		if (!old) {
			changes.push({
				kind: "added",
				path: `Web app: ${name}`,
				after: `api: ${app.api}`,
			});
		} else if (old.api !== app.api) {
			changes.push({
				kind: "changed",
				path: `Web app: ${name}`,
				before: `api: ${old.api}`,
				after: `api: ${app.api}`,
			});
		}
	}
	for (const [name, app] of prevApps) {
		if (!nextApps.has(name)) {
			changes.push({
				kind: "removed",
				path: `Web app: ${name}`,
				before: `api: ${app.api}`,
			});
		}
	}

	// 4. Runtimes (when layout is present).
	type RuntimeLayout = {
		readonly layout?: {
			readonly runtimes?: readonly {
				readonly name: string;
				readonly modules: readonly string[];
			}[];
		};
	};
	const prevRuntimes = new Map(
		((prev as RuntimeLayout | undefined)?.layout?.runtimes ?? []).map((r) => [
			r.name,
			r,
		]),
	);
	const nextRuntimes = new Map(
		((next as RuntimeLayout).layout?.runtimes ?? []).map((r) => [r.name, r]),
	);
	for (const [name, rt] of nextRuntimes) {
		const old = prevRuntimes.get(name);
		const afterMods = [...rt.modules].sort().join(", ");
		if (!old) {
			changes.push({
				kind: "added",
				path: `Runtime: ${name}`,
				after: `modules: ${afterMods}`,
			});
		} else {
			const beforeMods = [...old.modules].sort().join(", ");
			if (beforeMods !== afterMods) {
				changes.push({
					kind: "changed",
					path: `Runtime: ${name}`,
					before: `modules: ${beforeMods}`,
					after: `modules: ${afterMods}`,
				});
			}
		}
	}
	for (const [name, rt] of prevRuntimes) {
		if (!nextRuntimes.has(name)) {
			changes.push({
				kind: "removed",
				path: `Runtime: ${name}`,
				before: `modules: ${[...rt.modules].sort().join(", ")}`,
			});
		}
	}

	return changes;
}
