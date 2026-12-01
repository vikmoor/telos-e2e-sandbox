import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { CLOCK_RESOURCE_KEY, TestClock } from "../clock/index.ts";
import { databaseResourceKey } from "../database/index.ts";
import type { EventStore } from "../events/store.ts";
import {
	type HostManifest,
	openDatabase,
	type RunningApp,
	startApp,
	truncateAll,
} from "../internal/host/index.ts";
import { flushCoverage } from "../internal/runtime/coverage.ts";
import {
	bindResource,
	logger,
	resetLoadedEndpoints,
	resetResources,
} from "../internal/runtime/index.ts";
import { flushStoryboard } from "../internal/runtime/storyboard.ts";
import type { JobStore } from "../jobs/store.ts";

import { type TestOverride, testBindings } from "./overrides.ts";

export { TestClock } from "../clock/index.ts";
export { emailInbox } from "../email/worker.ts";
export {
	type ContractCases,
	type ContractTarget,
	contract,
} from "./contract.ts";
export { provide, type TestOverride } from "./overrides.ts";

export type TestApp = {
	/** Explicit deterministic worker control; no background polling in tests. */
	readonly jobs: JobStore;
	readonly events: EventStore;
	/** Send a request to the app's HTTP surface. `json` sets a JSON body and content type. */
	request(
		path: string,
		init?: Omit<RequestInit, "body"> & {
			readonly json?: unknown;
			readonly body?: RequestInit["body"];
		},
	): Promise<Response>;
	/** Convenience wrapper that decodes the JSON body (or `null` for 204). */
	json<T = unknown>(
		method: string,
		path: string,
		body?: unknown,
	): Promise<{ readonly status: number; readonly body: T }>;
	/** A global-fetch-compatible transport into the app, for generated browser clients. */
	fetch(input: string, init?: RequestInit): Promise<Response>;
	/** The frozen clock the app reads. Advance or set it to move time. */
	readonly clock: TestClock;
	/** Empty every table and return the clock to its start, keeping the booted app. */
	reset(): Promise<void>;
	dispose(): Promise<void>;
};

export type TestAppOptions = {
	readonly root?: string;
	/** Port adapters and secret values supplied with provide(handle, value). */
	readonly overrides?: readonly TestOverride[];
	/** Where the frozen clock starts. Defaults to 2026-01-01T00:00:00Z. */
	readonly clock?: string | number | Date;
};

function findRoot(from: string): string {
	let current = resolve(from);
	for (;;) {
		if (existsSync(join(current, "telos.app.ts"))) return current;
		const parent = dirname(current);
		if (parent === current) throw new Error(`No telos.app.ts above ${from}.`);
		current = parent;
	}
}

function readManifest(root: string): HostManifest {
	const genDir = process.env.TELOS_GEN_DIR
		? resolve(root, process.env.TELOS_GEN_DIR)
		: join(root, ".telos", "gen");
	const manifestPath = join(genDir, "manifest.json");
	if (!existsSync(manifestPath)) {
		throw new Error(
			`No generated manifest at ${manifestPath}. Run through \`telos test\` or \`telos gen\` first.`,
		);
	}
	return JSON.parse(readFileSync(manifestPath, "utf8")) as HostManifest;
}

/**
 * Boot the whole application in-process with fresh in-memory databases, test
 * port adapters, and a frozen clock, and return HTTP helpers. Generated
 * clients imported from `~telos/clients` call the same booted endpoints.
 * Call `dispose()` when done, or boot once and `reset()` between tests.
 */
export async function createTestApp(
	options: TestAppOptions = {},
): Promise<TestApp> {
	const root = options.root ?? findRoot(process.cwd());
	const manifest = readManifest(root);
	logger.level = "silent";
	const testClock = new TestClock(options.clock);
	const app: RunningApp = await startApp({
		root,
		manifest,
		mode: "test",
		clock: testClock,
		...testBindings(options.overrides),
	});
	const base = "http://telos.test";
	const request: TestApp["request"] = (path, init = {}) => {
		const { json, headers, ...rest } = init;
		const merged = new Headers(headers);
		let body = rest.body;
		if (json !== undefined) {
			merged.set("content-type", "application/json");
			body = JSON.stringify(json);
		}
		return Promise.resolve(
			app.fetch(new Request(base + path, { ...rest, headers: merged, body })),
		);
	};
	return {
		get jobs() {
			if (!app.jobs) throw new Error("No background commands declared.");
			return app.jobs;
		},
		get events() {
			if (!app.events) throw new Error("No event storage declared.");
			return app.events;
		},
		request,
		async json(method, path, body) {
			const response = await request(path, {
				method,
				...(body === undefined ? {} : { json: body }),
			});
			const decoded = response.status === 204 ? null : await response.json();
			return { status: response.status, body: decoded as never };
		},
		fetch: (input, init) =>
			Promise.resolve(
				app.fetch(
					new Request(input.startsWith("http") ? input : base + input, init),
				),
			),
		clock: testClock,
		reset: async () => {
			await app.reset();
			testClock.reset();
		},
		dispose: async () => {
			flushCoverage();
			flushStoryboard();
			await app.dispose();
		},
	};
}

export type TestDatabase = {
	readonly clock: TestClock;
	/** Empty every table, keeping schema and migrations. */
	reset(): Promise<void>;
	dispose(): Promise<void>;
};

/**
 * Boot one declared database in memory with its migrations applied and a
 * frozen clock, and nothing else: no ports, no endpoints. The fixture for
 * repository and query tests.
 */
export async function createTestDatabase(
	name: string,
	options: {
		readonly root?: string;
		readonly clock?: string | number | Date;
	} = {},
): Promise<TestDatabase> {
	const root = options.root ?? findRoot(process.cwd());
	const manifest = readManifest(root);
	const database = manifest.databases.find((entry) => entry.name === name);
	if (!database) {
		throw new Error(
			`No database named "${name}". Declared: ${manifest.databases.map((entry) => entry.name).join(", ") || "none"}.`,
		);
	}
	logger.level = "silent";
	resetResources();
	resetLoadedEndpoints();
	const testClock = new TestClock(options.clock);
	bindResource(CLOCK_RESOURCE_KEY, testClock);
	const { client } = await openDatabase(root, database, { kind: "memory" });
	const schema = await declaredSchema(root, database);
	bindResource(
		databaseResourceKey(name),
		drizzle({ client, ...(schema ? { schema } : {}) }),
	);
	return {
		clock: testClock,
		reset: async () => {
			await truncateAll(client);
			testClock.reset();
		},
		dispose: async () => {
			flushCoverage();
			flushStoryboard();
			resetResources();
			await (client as PGlite).close();
		},
	};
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
	const handle = module[database.exportName] as
		| { [key: symbol]: { schema?: Record<string, unknown> } }
		| undefined;
	return handle?.[Symbol.for("telos.database")]?.schema;
}

export { constructAdapter } from "./adapters.ts";
export { useTestApp, useTestDatabase } from "./hooks.ts";
export { type PortCall, type RecordingPort, recordingPort } from "./port.ts";
