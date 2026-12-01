import { spawnSync } from "node:child_process";

function git(root: string, args: readonly string[]): string | undefined {
	const result = spawnSync("git", [...args], { cwd: root, encoding: "utf8" });
	return result.status === 0 ? result.stdout.trim() : undefined;
}

/** The repository's top-level directory, or undefined outside git. */
export function gitRoot(root: string): string | undefined {
	return git(root, ["rev-parse", "--show-toplevel"]);
}
