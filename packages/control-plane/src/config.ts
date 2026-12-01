import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ComponentNames, Host, TelosConfig } from "telos/platform";
import { localHost } from "./local-host.ts";

const loaded = new Map<string, Promise<TelosConfig>>();
const overrides = new Map<string, TelosConfig>();
/** Supply a frozen console-worker configuration before reading any repository configuration. */
export function overrideConfig(root: string, config: TelosConfig): void {
	overrides.set(root, config);
	loaded.delete(root);
}

/** Resolve environment settings. The local configuration is memoized per root. */
export function loadConfig(
	root: string,
	options?: {
		readonly names?: ComponentNames;
		readonly stage?: string | undefined;
	},
): Promise<TelosConfig> {
	const override = overrides.get(root);
	if (override) return Promise.resolve(override);
	if (options?.stage === "local") return defaultLocal(root);
	let pending = loaded.get(root);
	if (!pending) {
		pending = defaultLocal(root);
		loaded.set(root, pending);
		pending.catch(() => loaded.delete(root));
	}
	return pending;
}

/** Forget the cached local config and any explicit override. */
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

/** A checkout uses the local host unless a Console worker supplied its host explicitly. */
export async function loadHost(root: string, _stage?: string): Promise<Host> {
	return overrides.get(root)?.host ?? localHost(root);
}

export function loadApplicationName(root: string): string {
	const path = join(root, ".telos", "gen", "manifest.json");
	if (!existsSync(path)) throw new Error("Run `telos gen` first.");
	return (JSON.parse(readFileSync(path, "utf8")) as { app: { name: string } })
		.app.name;
}
