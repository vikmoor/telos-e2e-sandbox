import { lstatSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	realpath,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { basename, dirname, extname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
	localFileDirectory,
	localFileStorage,
} from "telos/internal/file-storage";
import { deliverFile } from "telos/internal/files";
import {
	boundedBytes,
	ensureRendition,
	maxRenditionBytes,
	type RenditionJob,
} from "telos/internal/renditions";
import type { DeploymentPlan } from "telos/platform";
import { type TenantBinding, webDelivery } from "telos/web/delivery";
import { manageTenants } from "telos/web/tenants";

async function withRegistry<T>(
	path: string,
	operation: (db: import("bun:sqlite").Database) => T,
): Promise<T> {
	const { Database } = await import("bun:sqlite");
	const db = new Database(path, { create: true });
	try {
		db.run("PRAGMA busy_timeout = 5000");
		db.run(
			"CREATE TABLE IF NOT EXISTS bindings (host TEXT PRIMARY KEY, siteId TEXT NOT NULL, orgId TEXT NOT NULL)",
		);
		return operation(db);
	} finally {
		db.close();
	}
}

export type LocalTenantHandle = {
	readonly registry: string;
	readonly hosts: readonly string[];
};

export function localTenants(
	handle: LocalTenantHandle,
	lookup?: Parameters<typeof manageTenants>[1],
) {
	return manageTenants(
		{
			hosts: handle.hosts,
			registry: {
				put: (host, { siteId, orgId }) =>
					withRegistry(handle.registry, (db) => {
						const { changes } = db.run(
							`INSERT INTO bindings VALUES (?, ?, ?) ON CONFLICT(host) DO UPDATE
							SET siteId = excluded.siteId
							WHERE bindings.siteId = excluded.siteId AND bindings.orgId = excluded.orgId`,
							[host, siteId, orgId],
						);
						if (!changes)
							throw new Error(`Hostname ${host} already has a binding.`);
					}),
				remove: (host, { siteId, orgId }) =>
					withRegistry(handle.registry, (db) => {
						db.run(
							"DELETE FROM bindings WHERE host = ? AND siteId = ? AND orgId = ?",
							[host, siteId, orgId],
						);
					}),
			},
		},
		lookup,
	);
}

function hasPublicMarker(path: string) {
	return (
		lstatSync(`${path}.public`, { throwIfNoEntry: false })?.isFile() ?? false
	);
}

async function findObject(directory: string, key: string, publicOnly: boolean) {
	try {
		const root = await realpath(directory);
		const path = join(root, key);
		if (!path.startsWith(root + sep) || (await realpath(path)) !== path) return;
		const info = await stat(path, { bigint: true });
		if (!info.isFile()) return;
		if (publicOnly && !hasPublicMarker(path)) return;
		return {
			path,
			version: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(
				":",
			),
		};
	} catch (error) {
		if (
			!["ENOENT", "ENOTDIR"].includes(
				(error as NodeJS.ErrnoException).code ?? "",
			)
		)
			throw error;
	}
}

async function object(
	directory: string,
	key: string,
	method: string,
	publicOnly = false,
	request?: Request,
	expectedVersion?: string,
) {
	const entry = await findObject(directory, key, false);
	if (!entry) return new Response(null, { status: 404 });
	if (publicOnly && !hasPublicMarker(entry.path))
		return new Response(null, { status: 403 });
	if (expectedVersion && expectedVersion !== entry.version)
		return new Response(null, { status: 412 });
	const file = Bun.file(entry.path);
	const headers = new Headers({
		"accept-ranges": "bytes",
		"content-type": file.type,
		"content-length": String(file.size),
	});
	const range = method === "GET" && request?.headers.get("range");
	const match = range && /^bytes=(\d*)-(\d*)$/u.exec(range);
	if (!match) return new Response(method === "HEAD" ? null : file, { headers });
	const [, first, last] = match;
	const start = first ? Number(first) : Math.max(0, file.size - Number(last));
	const end =
		first && last ? Math.min(Number(last), file.size - 1) : file.size - 1;
	if (start > end || (!first && !last)) {
		headers.set("content-range", `bytes */${file.size}`);
		headers.set("content-length", "0");
		return new Response(null, { status: 416, headers });
	}
	headers.set("content-range", `bytes ${start}-${end}/${file.size}`);
	headers.set("content-length", String(end - start + 1));
	return new Response(file.slice(start, end + 1, file.type), {
		status: 206,
		headers,
	});
}

function localMediaKey(key: string) {
	if (key.split("/")[3] === "_telos") return `${key}/body${extname(key)}`;
	return basename(key).includes(".") ? key : `${key}/.source`;
}

async function publishRendition(directory: string, key: string, bytes: Buffer) {
	const root = await realpath(directory);
	const path = join(root, localMediaKey(key));
	const target = dirname(path);
	const parent = dirname(target);
	await mkdir(parent, { recursive: true });
	if ((await realpath(parent)) !== parent)
		throw new Error("Invalid rendition storage directory.");
	const temporary = await mkdtemp(join(parent, ".rendition-"));
	try {
		const body = join(temporary, basename(path));
		await writeFile(body, bytes);
		await writeFile(`${body}.public`, "");
		// Rename publishes the file and its visibility marker together. A
		// competing writer cannot replace a populated directory.
		try {
			await rename(temporary, target);
		} catch (error) {
			if (
				!["EEXIST", "ENOTEMPTY"].includes(
					(error as NodeJS.ErrnoException).code ?? "",
				)
			)
				throw error;
		}
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
}

async function renderLocally(job: RenditionJob, source: Buffer) {
	const worker = Bun.spawn(
		[
			process.execPath,
			"--smol",
			fileURLToPath(new URL("./rendition-worker.ts", import.meta.url)),
			JSON.stringify(job),
		],
		{
			stdin: source,
			stdout: "pipe",
			stderr: "inherit",
			timeout: 20_000,
			killSignal: "SIGKILL",
		},
	);
	try {
		const output = await boundedBytes(
			new Response(worker.stdout),
			maxRenditionBytes,
		);
		if ((await worker.exited) !== 0)
			throw new Error("Local rendition worker failed.");
		return output;
	} finally {
		if (worker.exitCode === null) worker.kill();
	}
}

export async function loadWebServer(
	stageDirectory: string,
	app: DeploymentPlan["webApps"][number],
	api: (request: Request) => Response | Promise<Response>,
) {
	const config = app.server?.delivery;
	if (!config) throw new Error("Missing packaged web server.");
	const directory = join(stageDirectory, "web-server", app.name);
	const module = await import(join(directory, "index.mjs"));
	if (typeof module.fetch !== "function")
		throw new Error(`Web app "${app.name}" must export fetch.`);
	const media = join(stageDirectory, config.media?.bucket ?? "");
	const files = config.routes.some((route) => route.origin === "files")
		? await localFileStorage(join(stageDirectory, localFileDirectory))
		: undefined;
	return webDelivery(config, app.api, {
		...(files
			? {
					files: (route, parts, request, binding, mode) =>
						deliverFile(files, route, parts, request, binding, mode),
				}
			: {}),
		binding: (host) =>
			withRegistry(
				join(directory, "tenants.sqlite"),
				(db) =>
					db
						.query<TenantBinding, [string]>(
							"SELECT siteId, orgId FROM bindings WHERE host = ?",
						)
						.get(host) ?? undefined,
			),
		server: module.fetch,
		api,
		asset: (key, method, request) =>
			object(
				join(stageDirectory, "web", app.name),
				key,
				method,
				false,
				request,
			),
		media: (key, method, request) =>
			object(media, localMediaKey(key), method, true, request),
		rendition: (job) =>
			ensureRendition(job, {
				version: async (key) =>
					(await findObject(media, localMediaKey(key), true))?.version,
				read: (key, version) =>
					object(media, localMediaKey(key), "GET", true, undefined, version),
				write: (key, bytes) => publishRendition(media, key, bytes),
				render: renderLocally,
			}),
		transform: (request) => fetch(request),
	});
}
