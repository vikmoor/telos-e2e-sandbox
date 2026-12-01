import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ApiContract, ApiMode, HttpMethod } from "telos/api";
import {
	COORDINATION_DATABASE,
	COORDINATION_MIGRATION,
	COORDINATION_SQL,
} from "telos/internal/coordination-schema";
import {
	JOBS_DATABASE,
	JOBS_SQL,
	SCHEDULES_SQL,
	TRACE_SQL,
} from "telos/internal/jobs-schema";
import { canonicalJson } from "telos/internal/wire";
import type {
	ApplicationManifest,
	SubscriptionManifest,
	TopicManifest,
} from "./model.ts";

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
	readonly fileCollections?: readonly string[];
	readonly buckets?: readonly string[];
	readonly caches?: readonly string[];
	readonly rateLimits?: readonly string[];
	readonly locks?: readonly string[];
	readonly mailers?: readonly CatalogMailer[];
	readonly secrets: readonly string[];
	readonly webApps: readonly { readonly name: string; readonly api: string }[];
	readonly routes: readonly CatalogRoute[];
	readonly hasFileCollections?: true;
	readonly layout: CatalogLayout;
	readonly fingerprint: string;
};

export type CatalogMailer = {
	readonly name: string;
	readonly database: string;
	readonly senderEnv: string;
	readonly apiKey: string;
};

export type CatalogModule = {
	readonly name: string;
	readonly schedules?: readonly {
		readonly id: string;
		readonly operation: string;
		readonly cron?: string;
		readonly everyMs?: number;
		readonly input?: unknown;
		readonly overlap?: "skip" | "queue";
		readonly environments?: Readonly<
			Record<
				string,
				false | { readonly cron?: string; readonly everyMs?: number }
			>
		>;
	}[];
	readonly endpoints: readonly CatalogEndpoint[];
	readonly topics?: readonly Omit<
		TopicManifest,
		"file" | "exportName" | "module"
	>[];
	readonly subscriptions?: readonly Omit<
		SubscriptionManifest,
		"file" | "exportName" | "module"
	>[];
	/** Databases registered by this module. */
	readonly databases: readonly string[];
	/** Ports registered by this module. */
	readonly ports: readonly string[];
	readonly repositories: readonly string[];
	readonly readers: readonly string[];
	/** Secret names this module declares. Never values. */
	readonly fileCollections?: readonly string[];
	readonly buckets?: readonly string[];
	readonly caches?: readonly string[];
	readonly rateLimits?: readonly string[];
	readonly locks?: readonly string[];
	readonly mailers?: readonly string[];
	readonly secrets: readonly string[];
};

export type CatalogPort = {
	readonly name: string;
	readonly module?: string;
};

export type CatalogEndpoint = Pick<ApiContract, "cache" | "rateLimit"> & {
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
	readonly auditLogs?: readonly string[];
	readonly events?: true;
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
			...(database.auditLogs ? { auditLogs: database.auditLogs } : {}),
			...(database.events ? { events: true as const } : {}),
			migrations: names,
			fingerprint,
		};
	});
	if (manifest.databases.some((db) => db.name === JOBS_DATABASE))
		throw new Error(`${JOBS_DATABASE} is reserved for background jobs.`);
	if (manifest.mailers?.length || manifest.apis.some((api) => api.background))
		databases.push({
			name: JOBS_DATABASE,
			migrations: ["0000_jobs.sql", "0001_schedules.sql", "0002_trace.sql"],
			fingerprint: sha256(JOBS_SQL + SCHEDULES_SQL + TRACE_SQL),
		});
	if (manifest.databases.some((db) => db.name === COORDINATION_DATABASE))
		throw new Error(`${COORDINATION_DATABASE} is reserved for coordination.`);
	if (manifest.rateLimits?.length || manifest.locks?.length)
		databases.push({
			name: COORDINATION_DATABASE,
			migrations: [COORDINATION_MIGRATION],
			fingerprint: sha256(COORDINATION_SQL),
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
	const moduleResources = (
		kind:
			| "fileCollections"
			| "buckets"
			| "caches"
			| "rateLimits"
			| "locks"
			| "mailers",
		entries: Parameters<typeof owned>[0] | undefined,
		module: string,
	) => {
		const names = owned(entries ?? [], module);
		return names.length ? { [kind]: names } : {};
	};
	const moduleSchedules = (name: string) => {
		const schedules = manifest.schedules?.filter((schedule) =>
			schedule.id.startsWith(`${name}.`),
		);
		return schedules?.length ? { schedules } : {};
	};
	const modules: CatalogModule[] = manifest.modules.map((module) => {
		const topics = manifest.topics
			?.filter((topic) => topic.module === module.name)
			.map(({ name, database, retentionDays, payload }) => ({
				name,
				database,
				retentionDays,
				payload,
			}));
		const subscriptions = manifest.subscriptions
			?.filter((sub) => sub.module === module.name)
			.map(({ name, topic, maxAttempts }) => ({ name, topic, maxAttempts }));
		return {
			name: module.name,
			...moduleSchedules(module.name),
			...(topics?.length ? { topics } : {}),
			...(subscriptions?.length ? { subscriptions } : {}),
			endpoints: manifest.apis
				.filter((api) => api.module === module.name)
				.map((api) => ({
					name: api.name,
					address: api.address,
					mode: api.mode,
					...(api.background ? { background: api.background } : {}),
					...(api.cache ? { cache: api.cache } : {}),
					...(api.rateLimit ? { rateLimit: api.rateLimit } : {}),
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
			...moduleResources(
				"fileCollections",
				manifest.fileCollections,
				module.name,
			),
			...moduleResources("buckets", manifest.buckets, module.name),
			...moduleResources("caches", manifest.caches, module.name),
			...moduleResources("rateLimits", manifest.rateLimits, module.name),
			...moduleResources("locks", manifest.locks, module.name),
			...moduleResources("mailers", manifest.mailers, module.name),
		};
	});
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
		...(manifest.fileCollections?.length
			? {
					fileCollections: manifest.fileCollections
						.map((entry) => entry.name)
						.sort(),
				}
			: {}),
		...(manifest.buckets?.length
			? { buckets: manifest.buckets.map((entry) => entry.name).sort() }
			: {}),
		...(manifest.caches?.length
			? { caches: manifest.caches.map((entry) => entry.name).sort() }
			: {}),
		...(manifest.rateLimits?.length
			? { rateLimits: manifest.rateLimits.map((entry) => entry.name).sort() }
			: {}),
		...(manifest.locks?.length
			? { locks: manifest.locks.map((entry) => entry.name).sort() }
			: {}),
		...(manifest.mailers?.length
			? {
					mailers: manifest.mailers.map(
						({ name, database, senderEnv, apiKey }) => ({
							name,
							database,
							senderEnv,
							apiKey,
						}),
					),
				}
			: {}),
		webApps: manifest.webApps.map((entry) => ({
			name: entry.name,
			api: entry.api,
		})),
		routes,
		...(manifest.hasFileCollections
			? { hasFileCollections: true as const }
			: {}),
		layout,
	};
	return { ...body, fingerprint: sha256(canonicalJson(body)) };
}
