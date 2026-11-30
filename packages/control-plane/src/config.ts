import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	type ComponentNames,
	type Host,
	needsComponentNames,
	type TelosConfig,
} from "telos/platform";
import { localHost } from "./local-host.ts";
import { stageShape } from "./stage.ts";
import { loadWorkspaceBinding } from "./workspace.ts";

/** The config file alone, without the host's document. Undefined when there is no file. */
export async function loadConfigFile(
	root: string,
): Promise<TelosConfig | undefined> {
	const path = join(root, "telos.config.ts");
	if (!existsSync(path)) return undefined;
	const module = (await import(resolve(path))) as {
		readonly default?: TelosConfig;
	};
	if (!module.default?.environments)
		throw new Error(`${path} must export defineTelosConfig(...) as default.`);
	return module.default;
}

const loaded = new Map<string, Promise<TelosConfig>>();
const overrides = new Map<string, TelosConfig>();
/** Supply a frozen console-worker configuration before reading any repository configuration. */
export function overrideConfig(root: string, config: TelosConfig): void {
	overrides.set(root, config);
	loaded.delete(root);
}

/** Hosted settings come from the workspace; local-only projects can use a file. */
export type ConfigSource = "file" | "host" | "none";

export async function configSource(root: string): Promise<ConfigSource> {
	const file = await loadConfigFile(root);
	const host = await workspaceHost(root, file);
	if (
		file &&
		host.name === "local" &&
		Object.keys(file.environments).length > 0
	)
		return "file";
	return (await host.records.getConfig(loadApplicationName(root)))
		? "host"
		: "none";
}

/** Resolve environment settings. Full workspace configurations are memoized per root. */
export function loadConfig(
	root: string,
	options?: {
		readonly names?: ComponentNames;
		readonly stage?: string | undefined;
	},
): Promise<TelosConfig> {
	const override = overrides.get(root);
	if (override) return Promise.resolve(override);
	if (options?.stage === "local") return resolveConfig(root, options);
	let pending = loaded.get(root);
	if (!pending) {
		pending = resolveConfig(root, options);
		loaded.set(root, pending);
		pending.catch(() => loaded.delete(root));
	}
	return pending;
}

/** Forget the memoized config, after writing a new document. */
export function forgetConfig(root: string): void {
	loaded.delete(root);
	overrides.delete(root);
}

async function defaultLocal(root: string): Promise<TelosConfig> {
	const configured = process.env.TELOS_LOCAL_PORT;
	const port = configured === undefined ? undefined : Number(configured);
	if (
		port !== undefined &&
		(!Number.isInteger(port) || port < 1 || port > 65535)
	)
		throw new Error("TELOS_LOCAL_PORT must be a port between 1 and 65535.");
	const { local } = await import("@telos/provider-local");
	return {
		host: localHost(root),
		environments: {
			local: { provider: local(port === undefined ? {} : { port }) },
		},
	};
}

async function workspaceHost(
	root: string,
	file: TelosConfig | undefined,
): Promise<Host> {
	return (await loadWorkspaceBinding(root)) ?? file?.host ?? localHost(root);
}

async function resolveConfig(
	root: string,
	options?: {
		readonly names?: ComponentNames;
		readonly stage?: string | undefined;
	},
): Promise<TelosConfig> {
	const file = await loadConfigFile(root);
	const localTarget = !file && options?.stage === "local";
	const host = localTarget ? localHost(root) : await workspaceHost(root, file);
	if (
		!file &&
		host.name === "local" &&
		!existsSync(join(root, ".telos", "config"))
	)
		return defaultLocal(root);
	if (
		file &&
		host.name === "local" &&
		Object.keys(file.environments).length > 0
	)
		return file;
	const manifestPath = join(root, ".telos", "gen", "manifest.json");
	const project =
		host.name === "local" && !file && !existsSync(manifestPath)
			? (await import("@telos/compiler")).generate(root).manifest.app.name
			: loadApplicationName(root);
	const document = await host.records.getConfig(project);
	if (!document) {
		if (!file && host.name === "local") return defaultLocal(root);
		const local = Object.fromEntries(
			Object.entries(file?.environments ?? {}).filter(
				([, entry]) => entry.provider.name === "local",
			),
		);
		if (file && Object.keys(local).length)
			return { ...file, environments: local };
		throw new Error(
			file
				? `telos.config.ts declares no environments and ${host.describe()} has no config for ${project}. Add environments in the console or with: telos config edit`
				: `${host.describe()} has no config for ${project}. Add environments in Telos Console.`,
		);
	}
	const { materializeConfig } = await import("./document.ts");
	// A document that still places whole kinds needs the app's declared names; the catalog has them.
	const names =
		options?.names ??
		(needsComponentNames(document) ? await declaredNames(root) : undefined);
	const resolved = await materializeConfig(document, {
		project,
		root,
		host,
		...(names ? { names } : {}),
	});
	const defaults =
		!file && host.name === "local" && !resolved.environments.local
			? (await defaultLocal(root)).environments
			: {};
	return {
		...resolved,
		environments: {
			...Object.fromEntries(
				Object.entries(file?.environments ?? {}).filter(
					([, entry]) => entry.provider.name === "local",
				),
			),
			...defaults,
			...resolved.environments,
		},
	};
}

/** Resolve the workspace, or use this machine for an explicitly local stage. */
export async function loadHost(root: string, stage?: string): Promise<Host> {
	if (overrides.has(root)) return overrides.get(root)?.host ?? localHost(root);
	const file = await loadConfigFile(root);
	if (
		(!file && stage === "local") ||
		(stage && file?.environments[stage]?.provider.name === "local")
	)
		return localHost(root);
	return workspaceHost(root, file);
}

/** The application's declared names, from its catalog, for upgrading a version 2 document. */
export async function declaredNames(root: string): Promise<ComponentNames> {
	const { buildCatalog, generate } = await import("@telos/compiler");
	const shape = stageShape(
		buildCatalog(root, generate(root).manifest),
		"config",
	);
	return {
		runtimes: shape.runtimes.map((runtime) => runtime.name),
		databases: shape.databases.map((database) => database.name),
		webApps: shape.webApps.map((app) => app.name),
	};
}

export function loadApplicationName(root: string): string {
	const path = join(root, ".telos", "gen", "manifest.json");
	if (!existsSync(path)) throw new Error("Run `telos gen` first.");
	return (JSON.parse(readFileSync(path, "utf8")) as { app: { name: string } })
		.app.name;
}
