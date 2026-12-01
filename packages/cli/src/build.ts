import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	type ApplicationCatalog,
	type ApplicationManifest,
	buildCatalog,
	generate,
} from "@telos/compiler";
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
import type { WebApp, WebAppConfig } from "telos/web";

const WEB_META = Symbol.for("telos.web");

import type { ApplicationDefinition } from "telos/app";
import type { BuildManifest } from "telos/platform";

export type { BuildManifest } from "telos/platform";

export function buildDirectory(root: string): string {
	return join(root, ".telos", "build");
}

function sha256File(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function bundleRuntime(
	root: string,
	output: string,
	name: string,
	files: boolean,
): Promise<string> {
	const entry = join(root, ".telos", "gen", "runtimes", `${name}.ts`);
	const outdir = join(output, "runtimes", name);
	mkdirSync(outdir, { recursive: true });
	const result = await Bun.build({
		entrypoints: [entry],
		outdir,
		target: "node",
		format: "esm",
		sourcemap: "linked",
		naming: "index.[ext]",
		// Local-only drivers never run in a deployed process; keep them out of the bundle.
		external: [
			"@electric-sql/pglite",
			"@electric-sql/pglite-socket",
			...(files ? ["bun:sqlite", "sharp", "unpdf", "@napi-rs/canvas"] : []),
		],
		throw: false,
	});
	if (!result.success) {
		throw new Error(
			`Bundling runtime ${name} failed:\n${result.logs.map((log) => `  ${log.message}`).join("\n")}`,
		);
	}
	return join(outdir, "index.js");
}

async function buildWebApp(
	root: string,
	output: string,
	entry: ApplicationManifest["webApps"][number],
): Promise<BuildManifest["webApps"][number]> {
	const module = (await import(resolve(root, entry.file))) as Record<
		string,
		unknown
	>;
	const app = module[entry.exportName] as WebApp | undefined;
	const config = app
		? (app as unknown as Record<symbol, WebAppConfig | undefined>)[WEB_META]
		: undefined;
	if (!app || !config)
		throw new Error(`${entry.file} does not export web app "${entry.name}".`);
	const directory = resolve(root, entry.directory);
	const [command, ...args] = config.build.command;
	if (!command)
		throw new Error(`Web app "${entry.name}" has no build command.`);
	const built = spawnSync(command, args, {
		cwd: directory,
		stdio: "inherit",
		env: { ...process.env, TELOS_API_PREFIX: config.api },
	});
	if (built.status !== 0)
		throw new Error(
			`Web app "${entry.name}" build exited with ${built.status}.`,
		);
	const produced = resolve(directory, config.build.output);
	if (!config.server && !existsSync(join(produced, "index.html"))) {
		throw new Error(
			`Web app "${entry.name}" build output ${produced} has no index.html.`,
		);
	}
	const assets = join("web", entry.name);
	if (config.server) {
		const source = realpathSync(resolve(directory, config.server.entry));
		const location = relative(realpathSync(produced), source);
		if (!isAbsolute(location) && !location.startsWith(`..${sep}`))
			throw new Error(
				`Web app "${entry.name}" must keep server.entry outside its asset output directory.`,
			);
		cpSync(produced, join(output, assets), {
			recursive: true,
			filter: (path) => {
				if (lstatSync(path).isSymbolicLink())
					throw new Error(
						`Web app "${entry.name}" asset output contains a symbolic link: ${path}.`,
					);
				return true;
			},
		});
		const server = join("web-server", entry.name, "index.mjs");
		const result = await Bun.build({
			entrypoints: [source],
			outdir: dirname(join(output, server)),
			naming: "index.mjs",
			target: "node",
			format: "esm",
			throw: false,
		});
		if (!result.success)
			throw new Error(
				`Bundling web server ${entry.name} failed:\n${result.logs.join("\n")}`,
			);
		return {
			name: entry.name,
			assets,
			api: config.api,
			spa: false,
			server: { entry: server, delivery: config.server.delivery },
		};
	}
	cpSync(produced, join(output, assets), { recursive: true });
	return { name: entry.name, assets, api: config.api, spa: config.spa };
}

/** Generate, bundle every runtime, build every web app, copy migrations, and write the build manifest. */
export async function build(
	root: string,
	manifest = generate(root).manifest,
): Promise<{
	readonly manifest: BuildManifest;
	readonly catalog: ApplicationCatalog;
	readonly directory: string;
}> {
	const catalog = buildCatalog(root, manifest);
	const output = buildDirectory(root);
	rmSync(output, { recursive: true, force: true });
	mkdirSync(output, { recursive: true });

	const runtimes: BuildManifest["runtimes"][number][] = [];
	for (const runtime of catalog.layout.runtimes)
		runtimes.push({
			name: runtime.name,
			modules: runtime.modules,
			entry: join("runtimes", runtime.name, "index.js"),
			sha256: sha256File(
				await bundleRuntime(
					root,
					output,
					runtime.name,
					Boolean(manifest.hasFileCollections),
				),
			),
		});

	const databases = manifest.databases.map((database) => {
		const target = join("databases", database.name, "migrations");
		cpSync(resolve(root, database.migrations), join(output, target), {
			recursive: true,
			filter: (source) => !source.includes(`${join("migrations", "meta")}`),
		});
		return { name: database.name, migrations: target };
	});

	if (manifest.mailers?.length || manifest.apis.some((api) => api.background)) {
		const migrations = join("databases", JOBS_DATABASE, "migrations");
		mkdirSync(join(output, migrations), { recursive: true });
		writeFileSync(join(output, migrations, "0000_jobs.sql"), JOBS_SQL);
		writeFileSync(
			join(output, migrations, "0001_schedules.sql"),
			SCHEDULES_SQL,
		);
		writeFileSync(join(output, migrations, "0002_trace.sql"), TRACE_SQL);
		databases.push({ name: JOBS_DATABASE, migrations });
	}
	if (manifest.rateLimits?.length || manifest.locks?.length) {
		const migrations = join("databases", COORDINATION_DATABASE, "migrations");
		mkdirSync(join(output, migrations), { recursive: true });
		writeFileSync(
			join(output, migrations, COORDINATION_MIGRATION),
			COORDINATION_SQL,
		);
		databases.push({ name: COORDINATION_DATABASE, migrations });
	}
	const webApps: BuildManifest["webApps"][number][] = [];
	for (const entry of manifest.webApps)
		webApps.push(await buildWebApp(root, output, entry));

	const definitions = manifest.hasFileCollections
		? (
				(await import(resolve(root, ".telos/gen/~telos/files.ts"))) as {
					fileCollections: ApplicationDefinition["fileCollections"];
				}
			).fileCollections
		: undefined;
	for (const app of webApps) {
		for (const route of app.server?.delivery.routes ?? []) {
			if (route.origin !== "files") continue;
			const collection = definitions?.find(
				(definition) => definition.name === route.collection,
			);
			if (
				!collection ||
				JSON.stringify(collection.delivery(route.pattern)) !==
					JSON.stringify(route)
			)
				throw new Error(
					`Web app "${app.name}" must use a registered file collection delivery route.`,
				);
		}
	}
	const built: BuildManifest = {
		version: 1,
		application: manifest.app.name,
		catalogFingerprint: catalog.fingerprint,
		runtimes,
		...(definitions
			? {
					files: {
						legacyBuckets: [
							...new Set(
								definitions.flatMap(({ options }) =>
									options.legacy ? [options.legacy.bucket] : [],
								),
							),
						],
					},
				}
			: {}),
		databases,
		...(manifest.buckets?.length
			? { buckets: manifest.buckets.map(({ name }) => ({ name })) }
			: {}),
		...(manifest.caches?.length
			? { caches: manifest.caches.map(({ name }) => ({ name })) }
			: {}),
		webApps,
	};
	writeFileSync(
		join(output, "manifest.json"),
		`${JSON.stringify(built, null, "\t")}\n`,
	);
	return { manifest: built, catalog, directory: output };
}

export function readBuildManifest(root: string): BuildManifest {
	const path = join(buildDirectory(root), "manifest.json");
	if (!existsSync(path))
		throw new Error(`No build at ${path}. Run \`telos build\` first.`);
	return JSON.parse(readFileSync(path, "utf8")) as BuildManifest;
}
