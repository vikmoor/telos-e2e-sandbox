import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import type { Hono } from "hono";
import {
	CLOCK_RESOURCE_KEY,
	type Clock,
	SystemClock,
	TestClock,
} from "../../clock/index.ts";
import {
	DATABASE_META,
	type Database,
	databaseResourceKey,
	relayOutboxes,
} from "../../database/index.ts";
import { JOBS_DATABASE } from "../../jobs/schema.ts";
import { JobStore } from "../../jobs/store.ts";
import {
	constructPort,
	type Port,
	type PortMode,
	portResourceKey,
} from "../../port/index.ts";
import { secretResourceKey, testPlaceholder } from "../../secret/index.ts";
import { readLocalSecrets } from "../../secret/local-store.ts";
import type { ExposedRoute } from "../http/index.ts";
import { type ControlRequest, control } from "../runtime/control.ts";
import {
	bindResource,
	endpointContracts,
	logger,
	resetEndpoints,
	resetLoadedEndpoints,
	resetResources,
} from "../runtime/index.ts";
import type { InvocationResult } from "../runtime/invoke.ts";
import { JOBS_RESOURCE } from "../runtime/invoke.ts";
import { lockHost, serveControl } from "./control-socket.ts";
import { applyMigrations, truncateAll } from "./migrate.ts";

export {
	appliedMigrations,
	applyMigrations,
	listMigrationFiles,
	truncateAll,
} from "./migrate.ts";

/** The subset of the compiler manifest the host needs. */
export type HostManifest = {
	readonly app: { readonly name: string };
	readonly databases: readonly {
		readonly name: string;
		/** Root-relative migrations directory. */
		readonly migrations: string;
		/** Root-relative declaration module, used to read the Drizzle schema. */
		readonly file?: string;
		readonly exportName?: string;
	}[];
	readonly ports?: readonly {
		readonly name: string;
		/** Root-relative declaration module. */
		readonly file: string;
		readonly exportName: string;
	}[];
	readonly secrets?: readonly { readonly name: string }[];
};

export type DatabaseStorage =
	| { readonly kind: "memory" }
	| { readonly kind: "local" };

/** `local` is `telos dev`: persisted databases, local port adapters. `test` is in-memory with test adapters. */
export type HostMode = "local" | "test";

export type StartAppOptions = {
	readonly root: string;
	readonly manifest: HostManifest;
	readonly mode: HostMode;
	/** CLI bootstraps without starting a worker. */
	readonly worker?: boolean;
	/** Instances to bind instead of constructing a port's adapter, by port name. */
	readonly ports?: Readonly<Record<string, object>>;
	/** The clock to bind. Defaults to the system clock in local mode and a frozen TestClock in test mode. */
	readonly clock?: Clock;
	/** Secret values by name. Local mode fills the rest from .telos/local/secrets.json; test mode from placeholders. */
	readonly secrets?: Readonly<Record<string, string>>;
};

export type RunningApp = {
	readonly jobs?: JobStore;
	readonly control: (request: ControlRequest) => Promise<InvocationResult>;
	readonly fetch: (request: Request) => Response | Promise<Response>;
	readonly routes: readonly ExposedRoute[];
	/** Declared secrets with no value in this process. Reading one throws. */
	readonly unsetSecrets: readonly string[];
	/** Empty every table in every database, keeping schema and migrations. */
	readonly reset: () => Promise<void>;
	readonly dispose: () => Promise<void>;
};

export function localDatabaseDirectory(root: string, name: string): string {
	return join(root, ".telos", "local", "databases", name);
}

export async function openDatabase(
	root: string,
	database: HostManifest["databases"][number],
	storage: DatabaseStorage,
): Promise<{ readonly client: PGlite; readonly applied: readonly string[] }> {
	const { PGlite } = await import("@electric-sql/pglite");
	let client: PGlite;
	if (storage.kind === "memory") {
		client = new PGlite();
	} else {
		const directory = localDatabaseDirectory(root, database.name);
		mkdirSync(directory, { recursive: true });
		client = new PGlite(directory);
	}
	await client.waitReady;
	const applied = await applyMigrations(
		client,
		resolve(root, database.migrations),
	);
	return { client, applied };
}

function assertOverridesDeclared(options: StartAppOptions): void {
	const declared = new Set(
		(options.manifest.ports ?? []).map((entry) => entry.name),
	);
	for (const name of Object.keys(options.ports ?? {})) {
		if (!declared.has(name)) {
			throw new Error(
				`No port named "${name}" is declared; cannot override it.`,
			);
		}
	}
}

async function declaredSchema(
	root: string,
	database: HostManifest["databases"][number],
): Promise<Record<string, unknown> | undefined> {
	if (!database.file || !database.exportName) return undefined;
	const module = (await import(resolve(root, database.file))) as Record<
		string,
		unknown
	>;
	const handle = module[database.exportName] as Database | undefined;
	return handle?.[DATABASE_META]?.schema;
}

function bindSecrets(options: StartAppOptions): string[] {
	const local = options.mode === "local" ? readLocalSecrets(options.root) : {};
	const unset: string[] = [];
	for (const { name } of options.manifest.secrets ?? []) {
		const value =
			options.secrets?.[name] ??
			local[name] ??
			(options.mode === "test" ? testPlaceholder(name) : undefined);
		if (value === undefined) {
			unset.push(name);
			continue;
		}
		bindResource(secretResourceKey(name), value);
	}
	return unset;
}

async function bindPorts(options: StartAppOptions): Promise<void> {
	const mode: PortMode = options.mode;
	const overrides = options.ports ?? {};
	for (const entry of options.manifest.ports ?? []) {
		const override = overrides[entry.name];
		if (override) {
			bindResource(portResourceKey(entry.name), override);
			continue;
		}
		const module = (await import(resolve(options.root, entry.file))) as Record<
			string,
			unknown
		>;
		const handle = module[entry.exportName] as Port<object> | undefined;
		if (!handle || handle.kind !== "port") {
			throw new Error(
				`${entry.file} does not export port "${entry.name}" as ${entry.exportName}.`,
			);
		}
		bindResource(
			portResourceKey(entry.name),
			await constructPort(handle, mode),
		);
	}
}

/**
 * Boot the application in this process: open and migrate every database,
 * construct or accept every port adapter, bind them by global name, register
 * endpoint loaders from the generated server module, and build the HTTP
 * surface from the generated http module.
 */
export async function startApp(options: StartAppOptions): Promise<RunningApp> {
	assertOverridesDeclared(options);
	const directory = join(options.root, ".telos", "local");
	const unlock = options.mode === "local" ? lockHost(directory) : undefined;
	const clients: PGlite[] = [];
	let stopWorker: (() => Promise<void>) | undefined;
	let stopControl: (() => Promise<void>) | undefined;
	try {
		resetResources();
		resetEndpoints();
		const storage: DatabaseStorage =
			options.mode === "test" ? { kind: "memory" } : { kind: "local" };
		for (const database of options.manifest.databases) {
			const { client, applied } = await openDatabase(
				options.root,
				database,
				storage,
			);
			clients.push(client);
			const schema = await declaredSchema(options.root, database);
			bindResource(
				databaseResourceKey(database.name),
				drizzle({ client, ...(schema ? { schema } : {}) }),
			);
			if (applied.length > 0) {
				logger.info({ database: database.name, applied }, "applied migrations");
			}
		}
		bindResource(
			CLOCK_RESOURCE_KEY,
			options.clock ??
				(options.mode === "test" ? new TestClock() : new SystemClock()),
		);
		const unsetSecrets = bindSecrets(options);
		await bindPorts(options);
		const generated = process.env.TELOS_GEN_DIR
			? join(resolve(options.root, process.env.TELOS_GEN_DIR), "~telos")
			: join(options.root, ".telos", "gen", "~telos");
		const server = await import(join(generated, "server.ts"));
		server.registerEndpoints();
		const http = (await import(join(generated, "http.ts"))) as {
			readonly exposedApiRoutes: readonly ExposedRoute[];
			readonly default: () => Hono;
		};
		const app = http.default();
		let jobs: JobStore | undefined;
		if (endpointContracts().some((c) => c.background)) {
			const { PGlite } = await import("@electric-sql/pglite");
			const directory = localDatabaseDirectory(options.root, JOBS_DATABASE);
			if (options.mode === "local") mkdirSync(directory, { recursive: true });
			const client =
				options.mode === "test" ? new PGlite() : new PGlite(directory);
			await client.waitReady;
			clients.push(client);
			jobs = new JobStore(client);
			await jobs.initialize();
			jobs.relay = relayOutboxes;
			bindResource(JOBS_RESOURCE, jobs);
			if (options.mode === "local" && options.worker !== false)
				stopWorker = jobs.start();
		}
		stopControl =
			options.mode === "local"
				? await serveControl(directory, (request) => control(request, jobs))
				: undefined;
		return {
			...(jobs ? { jobs } : {}),
			control: (request) => control(request, jobs),
			fetch: (request) => app.fetch(request),
			routes: http.exposedApiRoutes,
			unsetSecrets,
			reset: async () => {
				for (const client of clients) await truncateAll(client);
			},
			dispose: async () => {
				await stopControl?.();
				await stopWorker?.();
				resetLoadedEndpoints();
				resetResources();
				await Promise.all(clients.map((client) => client.close()));
				unlock?.();
			},
		};
	} catch (error) {
		await stopControl?.();
		await stopWorker?.();
		await Promise.allSettled(clients.map((client) => client.close()));
		resetResources();
		resetEndpoints();
		unlock?.();
		throw error;
	}
}
