import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
	type ApplicationManifest,
	buildCatalog,
	generate,
} from "@telos/compiler";
import { JOBS_DATABASE, JOBS_SQL } from "telos/internal/jobs-schema";
import type { WebApp, WebAppConfig } from "telos/web";

const WEB_META = Symbol.for("telos.web");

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
		external: ["@electric-sql/pglite", "@electric-sql/pglite-socket"],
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
	if (!existsSync(join(produced, "index.html"))) {
		throw new Error(
			`Web app "${entry.name}" build output ${produced} has no index.html.`,
		);
	}
	const assets = join("web", entry.name);
	cpSync(produced, join(output, assets), { recursive: true });
	return { name: entry.name, assets, api: config.api, spa: config.spa };
}

/** Generate, bundle every runtime, build every web app, copy migrations, and write the build manifest. */
export async function build(
	root: string,
): Promise<{ readonly manifest: BuildManifest; readonly directory: string }> {
	const { manifest } = generate(root);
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
			sha256: sha256File(await bundleRuntime(root, output, runtime.name)),
		});

	const databases = manifest.databases.map((database) => {
		const target = join("databases", database.name, "migrations");
		cpSync(resolve(root, database.migrations), join(output, target), {
			recursive: true,
			filter: (source) => !source.includes(`${join("migrations", "meta")}`),
		});
		return { name: database.name, migrations: target };
	});

	if (manifest.apis.some((api) => api.background)) {
		const migrations = join("databases", JOBS_DATABASE, "migrations");
		mkdirSync(join(output, migrations), { recursive: true });
		writeFileSync(join(output, migrations, "0000_jobs.sql"), JOBS_SQL);
		databases.push({ name: JOBS_DATABASE, migrations });
	}
	const webApps: BuildManifest["webApps"][number][] = [];
	for (const entry of manifest.webApps)
		webApps.push(await buildWebApp(root, output, entry));

	const built: BuildManifest = {
		version: 1,
		application: manifest.app.name,
		catalogFingerprint: catalog.fingerprint,
		runtimes,
		databases,
		webApps,
	};
	writeFileSync(
		join(output, "manifest.json"),
		`${JSON.stringify(built, null, "\t")}\n`,
	);
	return { manifest: built, directory: output };
}

export function readBuildManifest(root: string): BuildManifest {
	const path = join(buildDirectory(root), "manifest.json");
	if (!existsSync(path))
		throw new Error(`No build at ${path}. Run \`telos build\` first.`);
	return JSON.parse(readFileSync(path, "utf8")) as BuildManifest;
}
