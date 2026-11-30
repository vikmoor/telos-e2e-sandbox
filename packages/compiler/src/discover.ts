import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const APP_FILE = "telos.app.ts";

/** Walk up from `from` to the directory containing `telos.app.ts`. */
export function findApplicationRoot(from: string): string {
	let current = resolve(from);
	for (;;) {
		if (existsSync(join(current, APP_FILE))) return current;
		const parent = dirname(current);
		if (parent === current) {
			throw new Error(
				`No ${APP_FILE} found in ${from} or any parent directory.`,
			);
		}
		current = parent;
	}
}

export type DiscoveredFiles = { readonly root: string; readonly app: string };

/** Locate the explicit application entry point. Module discovery follows imports. */
export function discoverFiles(root: string): DiscoveredFiles {
	root = resolve(root);
	return { root, app: join(root, APP_FILE) };
}

export function isDirectory(path: string): boolean {
	return existsSync(path) && statSync(path).isDirectory();
}
