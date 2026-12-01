import { mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import type { Hono } from "hono";
import { bucketResourceKey } from "../../bucket/index.ts";
import { cacheResourceKey } from "../../cache/index.ts";
import {
	CLOCK_RESOURCE_KEY,
	type Clock,
	SystemClock,
	TestClock,
} from "../../clock/index.ts";
import {
	COORDINATION_DATABASE,
	COORDINATION_SQL,
} from "../../coordination/schema.ts";
import {
	bindCoordination,
	type CoordinationDeclarations,
	hasCoordination,
} from "../../coordination/store.ts";
import {
	DATABASE_META,
	type Database,
	databaseResourceKey,
	relayOutboxes,
} from "../../database/index.ts";
import type { Mailer } from "../../email/index.ts";
import { bindMailers } from "../../email/worker.ts";
import { EVENTS_RESOURCE, type Subscription } from "../../events/index.ts";
import { type EventManifest, EventStore } from "../../events/store.ts";
import type { DeclaredFileCollection } from "../../files/types.ts";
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
import { setTraceRuntime } from "../../trace/index.ts";
import { localCache } from "../data/cache.ts";
import { localBucket } from "../data/local-bucket.ts";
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
export type HostManifest = CoordinationDeclarations &
	EventManifest & {
		readonly app: { readonly name: string; readonly file?: string };
		readonly runtime?: string;
		readonly hasFileCollections?: true;
		readonly schedules?: readonly import("../../schedules/index.ts").RegisteredSchedule[];
		readonly databases: readonly {
			readonly name: string;
			readonly auditLogs?: readonly string[];
			readonly events?: true;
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
		readonly mailers?: readonly {
			readonly name: string;
			readonly file: string;
			readonly exportName: string;
		}[];
		readonly buckets?: readonly { readonly name: string }[];
		readonly caches?: readonly { readonly name: string }[];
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
	readonly events?: EventStore;
	readonly jobs?: JobStore;
	readonly control: (request: ControlRequest) => Promise<InvocationResult>;
	readonly fetch: (request: Request) => Response | Promise<Response>;
	readonly routes: readonly ExposedRoute[];
	/** Declared secrets with no value in this process. Reading one throws. */
	readonly unsetSecrets: readonly string[];
	/** Empty database tables and caches, and remove test bucket objects. */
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
	setTraceRuntime(options.manifest.app.name, options.mode);
	assertOverridesDeclared(options);
	const directory = join(options.root, ".telos", "local");
	const unlock = options.mode === "local" ? lockHost(directory) : undefined;
	const clients: PGlite[] = [];
	let coordination: PGlite | undefined;
	let testBuckets: string | undefined;
	const caches: ReturnType<typeof localCache>[] = [];
	let stopEvents: (() => Promise<void>) | undefined;
	let stopWorker: (() => Promise<void>) | undefined;
	let stopControl: (() => Promise<void>) | undefined;
	let releaseFiles: (() => Promise<void>) | undefined;
	let resetFiles: (() => Promise<void>) | undefined;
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
		const clock =
			options.clock ??
			(options.mode === "test" ? new TestClock() : new SystemClock());
		bindResource(CLOCK_RESOURCE_KEY, clock);
		if (options.mode === "test" && options.manifest.buckets?.length)
			testBuckets = await mkdtemp(join(tmpdir(), "telos-buckets-"));
		for (const { name } of options.manifest.buckets ?? []) {
			bindResource(
				bucketResourceKey(name),
				localBucket({
					kind: "local",
					directory: join(testBuckets ?? join(directory, "buckets"), name),
				}),
			);
		}
		for (const { name } of options.manifest.caches ?? []) {
			const cache = localCache(
				() => clock.timestamp(),
				options.mode === "local" ? join(directory, "caches", name) : undefined,
			);
			caches.push(cache);
			bindResource(cacheResourceKey(name), cache);
		}
		const unsetSecrets = bindSecrets(options);
		await bindPorts(options);
		const generated = process.env.TELOS_GEN_DIR
			? join(resolve(options.root, process.env.TELOS_GEN_DIR), "~telos")
			: join(options.root, ".telos", "gen", "~telos");
		if (hasCoordination(options.manifest)) {
			const { PGlite } = await import("@electric-sql/pglite");
			const path = localDatabaseDirectory(options.root, COORDINATION_DATABASE);
			if (options.mode === "local") mkdirSync(path, { recursive: true });
			const client = options.mode === "test" ? new PGlite() : new PGlite(path);
			clients.push(client);
			coordination = client;
			await client.exec(COORDINATION_SQL);
			bindCoordination(client, options.manifest.app.name, options.manifest);
		}
		const server = (await import(join(generated, "server.ts"))) as {
			registerEndpoints: () => void;
			loadSubscriptions?: () => Promise<Record<string, Subscription>>;
		};
		server.registerEndpoints();
		const http = (await import(join(generated, "http.ts"))) as {
			readonly exposedApiRoutes: readonly ExposedRoute[];
			readonly default: () => Hono;
		};
		const app = http.default();
		let files:
			| ReturnType<typeof import("../../files/runtime.ts").fileHttp>
			| undefined;
		if (options.manifest.hasFileCollections && options.manifest.app.file) {
			const { fileCollections } = (await import(
				join(generated, "files.ts")
			)) as { fileCollections: readonly DeclaredFileCollection[] };
			const { fileHttp } = await import("../../files/runtime.ts");
			const { localFileDirectory, localFileStorage } = await import(
				"../../files/storage.ts"
			);
			const testMode = options.mode === "test";
			const filesDirectory = testMode
				? await mkdtemp(join(tmpdir(), "telos-files-"))
				: join(directory, localFileDirectory);
			const previous = process.env.TELOS_FILE_DIRECTORY;
			process.env.TELOS_FILE_DIRECTORY = filesDirectory;
			if (testMode)
				resetFiles = async () => {
					await rm(filesDirectory, { recursive: true, force: true });
					mkdirSync(filesDirectory, { mode: 0o700 });
				};
			releaseFiles = async () => {
				if (previous === undefined) delete process.env.TELOS_FILE_DIRECTORY;
				else process.env.TELOS_FILE_DIRECTORY = previous;
				if (testMode)
					await rm(filesDirectory, { recursive: true, force: true });
			};
			const store = await localFileStorage(filesDirectory);
			files = fileHttp(store, fileCollections);
		}
		let events: EventStore | undefined;
		if (options.manifest.databases.some((database) => database.events)) {
			events = new EventStore(
				options.manifest,
				(await server.loadSubscriptions?.()) ?? {},
				() => clock.timestamp(),
			);
			bindResource(EVENTS_RESOURCE, events);
			if (options.mode === "local" && options.worker !== false)
				stopEvents = events.start();
		}
		const mailers = await Promise.all(
			(options.manifest.mailers ?? []).map(async (entry) => {
				const module = await import(resolve(options.root, entry.file));
				const handle = module[entry.exportName] as Mailer | undefined;
				if (handle?.kind !== "mailer" || handle.name !== entry.name)
					throw new Error(
						`Runtime entry has no declaration for mailer "${entry.name}".`,
					);
				return handle;
			}),
		);
		const mailJobs = bindMailers(mailers, "local");
		let jobs: JobStore | undefined;
		if (mailers.length || endpointContracts().some((c) => c.background)) {
			const { PGlite } = await import("@electric-sql/pglite");
			const directory = localDatabaseDirectory(options.root, JOBS_DATABASE);
			if (options.mode === "local") mkdirSync(directory, { recursive: true });
			const client =
				options.mode === "test" ? new PGlite() : new PGlite(directory);
			await client.waitReady;
			clients.push(client);
			jobs = new JobStore(
				client,
				undefined,
				undefined,
				{
					definitions: options.manifest.schedules ?? [],
					environment: process.env.TELOS_ENVIRONMENT ?? options.mode,
					now: () => clock.timestamp(),
				},
				mailJobs,
			);
			await jobs.initialize();
			jobs.relay = relayOutboxes;
			bindResource(JOBS_RESOURCE, jobs);
			if (options.mode === "local" && options.worker !== false)
				stopWorker = jobs.start();
		}
		stopControl =
			options.mode === "local"
				? await serveControl(directory, (request) =>
						control(request, jobs, events, mailers, options.manifest.databases),
					)
				: undefined;
		return {
			...(jobs ? { jobs } : {}),
			...(events ? { events } : {}),
			control: (request) =>
				control(request, jobs, events, mailers, options.manifest.databases),
			fetch: async (request) => (await files?.(request)) ?? app.fetch(request),
			routes: http.exposedApiRoutes,
			unsetSecrets,
			reset: async () => {
				for (const client of clients) {
					if (client !== coordination) await truncateAll(client);
				}
				await coordination?.exec(`
					delete from telos_rate_limits;
					update telos_locks set owner = null, expires_at = '-infinity' where owner is not null;
				`);
				for (const cache of caches) cache.clear();
				if (testBuckets)
					await rm(testBuckets, { recursive: true, force: true });
				await resetFiles?.();
			},
			dispose: async () => {
				await stopControl?.();
				await stopWorker?.();
				await stopEvents?.();
				resetLoadedEndpoints();
				resetResources();
				await Promise.all(clients.map((client) => client.close()));
				if (testBuckets)
					await rm(testBuckets, { recursive: true, force: true });
				await releaseFiles?.();
				unlock?.();
			},
		};
	} catch (error) {
		await stopControl?.();
		await stopWorker?.();
		await stopEvents?.();
		await Promise.allSettled(clients.map((client) => client.close()));
		await releaseFiles?.();
		resetResources();
		resetEndpoints();
		if (testBuckets) await rm(testBuckets, { recursive: true, force: true });
		unlock?.();
		throw error;
	}
}
