import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

/** Where `telos dev` reads secret values from. Gitignored with the rest of `.telos/`. */
export function localSecretsPath(root: string): string {
	return join(root, ".telos", "local", "secrets.json");
}

export function readLocalSecrets(root: string): Record<string, string> {
	const path = localSecretsPath(root);
	if (!existsSync(path)) return {};
	return JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
}

export function writeLocalSecrets(
	root: string,
	secrets: Readonly<Record<string, string>>,
): void {
	const path = localSecretsPath(root);
	mkdirSync(dirname(path), { recursive: true });
	// Written beside it and renamed over it, so a reader never sees part of the file.
	const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		writeFileSync(temporary, `${JSON.stringify(secrets, null, "\t")}\n`, {
			mode: 0o600,
		});
		chmodSync(temporary, 0o600);
		renameSync(temporary, path);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
}
