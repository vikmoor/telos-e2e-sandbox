import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);

/** The CLI version telos manages: pinned to the SDK it ships with. */
export function pulumiVersion(): string {
	return (require("@pulumi/pulumi/package.json") as { version: string })
		.version;
}

/** Where the managed CLI lives, outside any project: ~/.telos/tools/pulumi/<version>. */
export function pulumiRoot(version: string = pulumiVersion()): string {
	return join(
		process.env.TELOS_TOOLS_DIR ?? join(homedir(), ".telos", "tools"),
		"pulumi",
		version,
	);
}

export function pulumiInstalled(version: string = pulumiVersion()): boolean {
	const binary = process.platform === "win32" ? "pulumi.exe" : "pulumi";
	return existsSync(join(pulumiRoot(version), "bin", binary));
}

/**
 * The managed Pulumi CLI, installing it on first use. A Pulumi on PATH is
 * ignored so every machine and CI runner uses the same pinned version.
 */
export async function ensurePulumi(
	log: (message: string) => void = () => undefined,
) {
	const { PulumiCommand } = await import("@pulumi/pulumi/automation");
	const semver = await import("semver");
	const version = new semver.SemVer(pulumiVersion());
	const root = pulumiRoot(version.version);
	if (pulumiInstalled(version.version))
		return PulumiCommand.get({ root, version, skipVersionCheck: true });
	log(`installing pulumi ${version.version} into ${root} (one-time download)`);
	return PulumiCommand.install({ root, version });
}
