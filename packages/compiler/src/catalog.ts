import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ApiMode, HttpMethod } from "telos/api";
import { JOBS_DATABASE, JOBS_SQL } from "telos/internal/jobs-schema";
import { canonicalJson } from "telos/internal/wire";
import type { ApplicationManifest } from "./model.ts";

/**
 * The catalog is the provider-neutral description of an application that
 * deployment consumes: what exists, how it is addressed, and a fingerprint
 * that changes only when something deployable changes. It carries no file
 * paths, secrets, or provider details.
 */
export type ApplicationCatalog = {
	readonly version: 1;
	readonly application: string;
	readonly modules: readonly CatalogModule[];
	readonly databases: readonly CatalogDatabase[];
	readonly ports: readonly CatalogPort[];
	/** Every declared secret name. */
	readonly secrets: readonly string[];
	readonly webApps: readonly { readonly name: string; readonly api: string }[];
	readonly routes: readonly CatalogRoute[];
	readonly layout: CatalogLayout;
	readonly fingerprint: string;
};

export type CatalogModule = {
	readonly name: string;
	readonly endpoints: readonly CatalogEndpoint[];
	/** Databases registered by this module. */
	readonly databases: readonly string[];
	/** Ports registered by this module. */
	readonly ports: readonly string[];
	readonly repositories: readonly string[];
	readonly readers: readonly string[];
	/** Secret names this module declares. Never values. */
	readonly secrets: readonly string[];
};

export type CatalogPort = {
	readonly name: string;
	readonly module?: string;
};

export type CatalogEndpoint = {
	readonly name: string;
	readonly address: string;
	readonly mode: ApiMode;
	readonly background?: import("telos/jobs").BackgroundOptions;
	readonly fingerprint: string;
	readonly http?: { readonly method: HttpMethod; readonly path: string };
};

export type CatalogDatabase = {
	readonly name: string;
	readonly module?: string;
	readonly migrations: readonly string[];
	readonly fingerprint: string;
};

export type CatalogRoute = {
	readonly method: HttpMethod;
	readonly path: string;
	readonly address: string;
};

export type CatalogLayout = {
	/** `monolith`: one runtime holds every module. `split`: the application names its runtimes and calls between them cross a boundary. */
	readonly kind: "monolith" | "split";
	readonly runtimes: readonly {
		readonly name: string;
		readonly modules: readonly string[];
	}[];
};

function sha256(input: string): string {
	return createHash("sha256").update(input).digest("hex");
}

function migrationsOf(
	root: string,
	directory: string,
): { names: string[]; fingerprint: string } {
	const names = readdirSync(resolve(root, directory))
		.filter((name) => name.endsWith(".sql"))
		.sort();
	const entries = names.map((name) => ({
		name,
		sha256: sha256(readFileSync(join(resolve(root, directory), name), "utf8")),
	}));
	return { names, fingerprint: sha256(canonicalJson(entries)) };
}

/** Derive the catalog from a compiled manifest. Pure apart from reading migration files. */
export function buildCatalog(
	root: string,
	manifest: ApplicationManifest,
): ApplicationCatalog {
	const incomplete: string[] = [];
	for (const api of manifest.apis) {
		if (api.unimplemented)
			incomplete.push(`endpoint ${api.address} (unimplemented)`);
		if (api.httpPending)
			incomplete.push(`endpoint ${api.address} (pending HTTP binding)`);
		if (api.contractUnknown)
			incomplete.push(`endpoint ${api.address} (contract unknown)`);
	}
	for (const port of manifest.ports) {
		if (port.unimplemented)
			incomplete.push(`port ${port.name} (unimplemented)`);
	}
	if (incomplete.length > 0) {
		throw new Error(
			`Cannot build a deployable catalog from an incomplete design: ${incomplete.join(", ")}.`,
		);
	}
	const databases: CatalogDatabase[] = manifest.databases.map((database) => {
		const { names, fingerprint } = migrationsOf(root, database.migrations);
		const module = database.module;
		return {
			name: database.name,
			...(module ? { module } : {}),
			migrations: names,
			fingerprint,
		};
	});
	if (manifest.databases.some((db) => db.name === JOBS_DATABASE))
		throw new Error(`${JOBS_DATABASE} is reserved for background jobs.`);
	if (manifest.apis.some((api) => api.background))
		databases.push({
			name: JOBS_DATABASE,
			migrations: ["0000_jobs.sql"],
			fingerprint: sha256(JOBS_SQL),
		});
	const ports: CatalogPort[] = manifest.ports.map((entry) => {
		const module = entry.module;
		return { name: entry.name, ...(module ? { module } : {}) };
	});
	const owned = (
		entries: readonly { name: string; module?: string }[],
		module: string,
	) =>
		entries
			.filter((entry) => entry.module === module)
			.map((entry) => entry.name);
	const modules: CatalogModule[] = manifest.modules.map((module) => ({
		name: module.name,
		endpoints: manifest.apis
			.filter((api) => api.module === module.name)
			.map((api) => ({
				name: api.name,
				address: api.address,
				mode: api.mode,
				...(api.background ? { background: api.background } : {}),
				fingerprint: api.fingerprint,
				...(api.expose && api.method && api.path
					? { http: { method: api.method, path: api.path } }
					: {}),
			})),
		databases: databases
			.filter((database) => database.module === module.name)
			.map((database) => database.name),
		ports: ports
			.filter((entry) => entry.module === module.name)
			.map((entry) => entry.name),
		repositories: owned(manifest.repositories, module.name),
		readers: owned(manifest.readers, module.name),
		secrets: owned(manifest.secrets, module.name),
	}));
	const routes: CatalogRoute[] = manifest.apis
		.filter((api) => api.expose && api.method && api.path)
		.map((api) => ({
			method: api.method as HttpMethod,
			path: api.path as string,
			address: api.address,
		}));
	const layout: CatalogLayout = {
		kind: manifest.runtimes.length > 1 ? "split" : "monolith",
		runtimes: manifest.runtimes.map((runtime) => ({
			name: runtime.name,
			modules: runtime.modules,
		})),
	};
	const body = {
		version: 1 as const,
		application: manifest.app.name,
		modules,
		databases,
		ports,
		secrets: manifest.secrets.map((entry) => entry.name).sort(),
		webApps: manifest.webApps.map((entry) => ({
			name: entry.name,
			api: entry.api,
		})),
		routes,
		layout,
	};
	return { ...body, fingerprint: sha256(canonicalJson(body)) };
}

/** The committed catalog baseline. `telos catalog --check` diffs against it. */
export function catalogPath(root: string): string {
	return join(root, "telos.catalog.json");
}

/** Build the catalog and write it to `telos.catalog.json`. Returns whether the file changed. */
export function writeCatalog(
	root: string,
	manifest: ApplicationManifest,
): {
	readonly catalog: ApplicationCatalog;
	readonly path: string;
	readonly changed: boolean;
} {
	const catalog = buildCatalog(root, manifest);
	const path = catalogPath(root);
	const content = `${JSON.stringify(catalog, null, "\t")}\n`;
	const changed = !existsSync(path) || readFileSync(path, "utf8") !== content;
	if (changed) {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content);
	}
	return { catalog, path, changed };
}
