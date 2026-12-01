import { resolve } from "node:path";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { Hono } from "hono";
import { bucketResourceKey } from "../../bucket/index.ts";
import { cacheResourceKey } from "../../cache/index.ts";
import { CLOCK_RESOURCE_KEY, SystemClock } from "../../clock/index.ts";
import { COORDINATION_DATABASE } from "../../coordination/schema.ts";
import { bindCoordination, hasCoordination } from "../../coordination/store.ts";
import {
	DATABASE_META,
	type DatabaseMeta,
	databaseResourceKey,
	relayOutboxes,
} from "../../database/index.ts";
import type { Mailer } from "../../email/index.ts";
import { bindMailers } from "../../email/worker.ts";
import { EVENTS_RESOURCE, type Subscription } from "../../events/index.ts";
import { EventStore } from "../../events/store.ts";
import { JOBS_DATABASE } from "../../jobs/schema.ts";
import { JobStore } from "../../jobs/store.ts";
import { constructPort, type Port, portResourceKey } from "../../port/index.ts";
import { secretResourceKey } from "../../secret/index.ts";
import { setTraceRuntime } from "../../trace/index.ts";
import { localCache, upstashCache } from "../data/cache.ts";
import { localBucket } from "../data/local-bucket.ts";
import type { BucketBinding, CacheBinding } from "../data/types.ts";
import type { ExposedRoute } from "../http/index.ts";
import { type ControlRequest, control } from "../runtime/control.ts";
import {
	bindResource,
	endpointContracts,
	localOperations,
	logger,
	type RemoteTransport,
	resetEndpoints,
	resetLoadedEndpoints,
	resetResources,
	setRemoteTransport,
} from "../runtime/index.ts";
import { type InvocationResult, JOBS_RESOURCE } from "../runtime/invoke.ts";
import type { HostManifest } from "./index.ts";
import { applyMigrations, type MigrationClient } from "./migrate.ts";

export type { BucketBinding, CacheBinding } from "../data/types.ts";

/** What a deployed process receives from its provider, by declaration name. */
export type DeployedBindings = {
	readonly jobsWorker?: boolean;
	readonly scheduleEnvironment?: string;
	readonly emailMode?: "local" | "resend";
	readonly buckets?: Readonly<Record<string, BucketBinding>>;
	readonly caches?: Readonly<Record<string, CacheBinding>>;
	readonly databases: Readonly<Record<string, { readonly url: string }>>;
	readonly secrets: Readonly<Record<string, string>>;
};

/** Declaration handles, imported statically by the generated runtime entry so a bundler can follow them. */
export type DeployedModules = {
	/** Any database() handle regardless of its schema type; only its declaration metadata is read. */
	readonly databases: Readonly<
		Record<string, { readonly [DATABASE_META]: DatabaseMeta }>
	>;
	readonly ports: Readonly<Record<string, Port<object>>>;
	readonly mailers?: Readonly<Record<string, Mailer>>;
	readonly server: () => Promise<unknown>;
	readonly http: () => Promise<{
		readonly exposedApiRoutes: readonly ExposedRoute[];
		readonly default: () => Hono;
	}>;
};

export type DeployedApp = {
	readonly events?: EventStore;
	readonly jobs?: JobStore;
	readonly control: (request: ControlRequest) => Promise<InvocationResult>;
	/** Give this runtime its way to the other runtimes of a split application. The provider calls it once at start. */
	readonly connect: (transport: RemoteTransport) => void;
	readonly fetch: (request: Request) => Response | Promise<Response>;
	readonly routes: readonly ExposedRoute[];
	readonly dispose: () => Promise<void>;
};

export type DeployedConnection = {
	readonly db: PgDatabase<PgQueryResultHKT, Record<string, unknown>>;
	readonly migrations: MigrationClient;
	readonly close: () => Promise<void>;
};

export function readBindingsFromEnvironment(
	env: NodeJS.ProcessEnv = process.env,
): DeployedBindings {
	const raw = env.TELOS_BINDINGS;
	if (!raw)
		throw new Error(
			"TELOS_BINDINGS is not set; the provider must supply runtime bindings.",
		);
	return JSON.parse(raw) as DeployedBindings;
}

/**
 * Open a database by URL. `postgres://` uses node-postgres; `pglite://<dir>`
 * embeds PGlite at that directory (or `pglite://memory`), which the local
 * stage uses so a deployed bundle runs on a laptop with no database server.
 * Drivers load lazily so a process only pays for the one it uses.
 */
export async function openDeployedDatabase(
	url: string,
	schema?: Record<string, unknown>,
): Promise<DeployedConnection> {
	if (url.startsWith("pglite://")) {
		const [{ PGlite }, { drizzle }] = await Promise.all([
			import("@electric-sql/pglite"),
			import("drizzle-orm/pglite"),
		]);
		const directory = url.slice("pglite://".length);
		const client =
			directory === "memory" ? new PGlite() : new PGlite(directory);
		await client.waitReady;
		return {
			db: (schema
				? drizzle({ client, schema })
				: drizzle({ client })) as DeployedConnection["db"],
			migrations: client,
			close: () => client.close(),
		};
	}
	const [{ Pool }, { drizzle }, { migrationClientFor }] = await Promise.all([
		import("pg"),
		import("drizzle-orm/node-postgres"),
		import("./pg-client.ts"),
	]);
	const pool = new Pool({ connectionString: url });
	return {
		db: (schema
			? drizzle(pool, { schema })
			: drizzle(pool)) as DeployedConnection["db"],
		migrations: migrationClientFor(pool),
		close: () => pool.end(),
	};
}

/**
 * Boot the application in a deployed process: a database per declaration
 * from its binding URL, secret values from the provider, default port
 * adapters, the system clock. Migrations are the provider's job at deploy
 * time, not the process's.
 */
export async function startDeployed(options: {
	readonly manifest: HostManifest;
	readonly jobsOperator?: true;
	readonly modules: DeployedModules;
	readonly bindings?: DeployedBindings;
	readonly fileHttp?: (request: Request) => Promise<Response | undefined>;
}): Promise<DeployedApp> {
	setTraceRuntime(
		options.manifest.app.name,
		options.manifest.runtime ?? "application",
	);
	const bindings = options.bindings ?? readBindingsFromEnvironment();
	resetResources();
	resetEndpoints();
	const mailers = (options.manifest.mailers ?? []).map(({ name }) => {
		const handle = options.modules.mailers?.[name];
		if (handle?.kind !== "mailer" || handle.name !== name)
			throw new Error(`Runtime entry has no declaration for mailer "${name}".`);
		return handle;
	});
	const mailJobs = bindMailers(mailers, bindings.emailMode ?? "resend");
	bindResource(CLOCK_RESOURCE_KEY, new SystemClock());
	for (const { name } of options.manifest.buckets ?? []) {
		const binding = bindings.buckets?.[name];
		if (!binding) throw new Error(`No binding for bucket "${name}".`);
		switch (binding.kind) {
			case "local":
				bindResource(bucketResourceKey(name), localBucket(binding));
				break;
			case "s3": {
				const { s3Bucket } = await import("../data/s3.ts");
				bindResource(bucketResourceKey(name), s3Bucket(binding));
				break;
			}
			default:
				throw new Error(`Unsupported binding for bucket "${name}".`);
		}
	}
	for (const { name } of options.manifest.caches ?? []) {
		const binding = bindings.caches?.[name];
		if (!binding) throw new Error(`No binding for cache "${name}".`);
		switch (binding.kind) {
			case "local":
				bindResource(
					cacheResourceKey(name),
					localCache(Date.now, binding.directory),
				);
				break;
			case "upstash":
				bindResource(cacheResourceKey(name), upstashCache(binding));
				break;
			default:
				throw new Error(`Unsupported binding for cache "${name}".`);
		}
	}
	const connections: DeployedConnection[] = [];
	if (hasCoordination(options.manifest)) {
		const binding = bindings.databases[COORDINATION_DATABASE];
		if (!binding)
			throw new Error(
				`Missing ${COORDINATION_DATABASE} binding for coordination.`,
			);
		const connection = await openDeployedDatabase(binding.url);
		connections.push(connection);
		bindCoordination(
			connection.migrations,
			options.manifest.app.name,
			options.manifest,
		);
	}
	for (const database of options.manifest.databases) {
		const binding = bindings.databases[database.name];
		if (!binding)
			throw new Error(`No binding for database "${database.name}".`);
		const handle = options.modules.databases[database.name];
		const connection = await openDeployedDatabase(
			binding.url,
			handle?.[DATABASE_META]?.schema,
		);
		connections.push(connection);
		bindResource(databaseResourceKey(database.name), connection.db);
	}
	for (const { name } of options.manifest.secrets ?? []) {
		const value = bindings.secrets[name];
		if (value === undefined)
			throw new Error(`No binding for secret "${name}".`);
		bindResource(secretResourceKey(name), value);
	}
	for (const entry of options.manifest.ports ?? []) {
		const handle = options.modules.ports[entry.name];
		if (!handle)
			throw new Error(`Runtime entry has no module for port "${entry.name}".`);
		bindResource(
			portResourceKey(entry.name),
			await constructPort(handle, "default"),
		);
	}
	const server = (await options.modules.server()) as {
		registerEndpoints?: () => void;
		loadSubscriptions?: () => Promise<Record<string, Subscription>>;
	};
	server?.registerEndpoints?.();
	const http = await options.modules.http();
	const app = http.default();
	let events: EventStore | undefined;
	let stopEvents: (() => Promise<void>) | undefined;
	if (options.manifest.databases.some((database) => database.events)) {
		events = new EventStore(
			options.manifest,
			(await server.loadSubscriptions?.()) ?? {},
		);
		bindResource(EVENTS_RESOURCE, events);
		if (
			bindings.jobsWorker !== false &&
			options.manifest.databases.some(
				({ name, events }) =>
					events && bindings.databases[name]?.url.startsWith("pglite://"),
			)
		)
			stopEvents = events.start();
	}
	let jobs: JobStore | undefined;
	let stopWorker: (() => Promise<void>) | undefined;

	if (
		options.jobsOperator ||
		mailers.length ||
		endpointContracts().some((c) => c.background)
	) {
		const binding = bindings.databases[JOBS_DATABASE];
		if (!binding)
			throw new Error(
				`Missing ${JOBS_DATABASE} binding for background commands.`,
			);
		const connection = await openDeployedDatabase(binding.url);
		connections.push(connection);
		// Every runtime shares the queue; each runs only the jobs whose code it holds.
		jobs = new JobStore(
			connection.migrations,
			undefined,
			localOperations,
			{
				definitions: options.manifest.schedules ?? [],
				environment:
					process.env.TELOS_ENVIRONMENT ??
					bindings.scheduleEnvironment ??
					"local",
			},
			mailJobs,
		);
		jobs.relay = relayOutboxes;
		bindResource(JOBS_RESOURCE, jobs);
		// Serverless providers explicitly drain jobs in an invocation; no detached work.
		if (binding.url.startsWith("pglite://") && bindings.jobsWorker !== false)
			stopWorker = jobs.start();
	}

	logger.info(
		{ app: options.manifest.app.name, routes: http.exposedApiRoutes.length },
		"deployed app started",
	);
	return {
		...(jobs ? { jobs } : {}),
		...(events ? { events } : {}),
		control: (request) =>
			control(request, jobs, events, mailers, options.manifest.databases),
		connect: (transport) => setRemoteTransport(transport),
		fetch: async (request) =>
			(await options.fileHttp?.(request)) ?? app.fetch(request),
		routes: http.exposedApiRoutes,
		dispose: async () => {
			await stopWorker?.();
			await stopEvents?.();
			setRemoteTransport(undefined);
			resetLoadedEndpoints();
			resetResources();
			await Promise.all(connections.map((connection) => connection.close()));
		},
	};
}

/** Apply a database's migrations over a URL. Providers call this at deploy time. */
export async function migrateDeployed(options: {
	readonly url: string;
	readonly migrations: string;
	readonly root?: string;
}): Promise<readonly string[]> {
	const connection = await openDeployedDatabase(options.url);
	try {
		return await applyMigrations(
			connection.migrations,
			resolve(options.root ?? "", options.migrations),
		);
	} finally {
		await connection.close();
	}
}
