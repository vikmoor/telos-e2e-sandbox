import { spawnSync } from "node:child_process";

function git(root: string, args: readonly string[]): string | undefined {
	const result = spawnSync("git", [...args], { cwd: root, encoding: "utf8" });
	return result.status === 0 ? result.stdout.trim() : undefined;
}

/** The repository's top-level directory, or undefined outside git. */
export function gitRoot(root: string): string | undefined {
	return git(root, ["rev-parse", "--show-toplevel"]);
}

/** `owner/name` from a GitHub remote URL in any of its spellings, or undefined for other hosts. */
export function parseGithubRepository(remote: string): string | undefined {
	const match =
		/^(?:https?:\/\/|git@|ssh:\/\/git@)github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/u.exec(
			remote.trim(),
		);
	return match ? `${match[1]}/${match[2]}` : undefined;
}

/** The GitHub repository behind `origin`, or undefined. */
export function originRepository(root: string): string | undefined {
	const remote = git(root, ["remote", "get-url", "origin"]);
	return remote ? parseGithubRepository(remote) : undefined;
}

/** The remote's default branch: from origin/HEAD, else `gh`, else "main". */
export function defaultBranch(root: string): string {
	const head = git(root, [
		"symbolic-ref",
		"--short",
		"refs/remotes/origin/HEAD",
	]);
	if (head?.startsWith("origin/")) return head.slice("origin/".length);
	const gh = spawnSync(
		"gh",
		[
			"repo",
			"view",
			"--json",
			"defaultBranchRef",
			"-q",
			".defaultBranchRef.name",
		],
		{ cwd: root, encoding: "utf8" },
	);
	if (gh.status === 0 && gh.stdout.trim()) return gh.stdout.trim();
	return "main";
}

/** Whether the GitHub CLI is installed and logged in. */
export function ghAvailable(): boolean {
	const result = spawnSync("gh", ["auth", "status"], { encoding: "utf8" });
	return result.status === 0;
}

/** Set a repository variable through the GitHub CLI. Returns an error message on failure. */
export function setRepositoryVariable(
	repository: string,
	name: string,
	value: string,
): string | undefined {
	const result = spawnSync(
		"gh",
		["variable", "set", name, "--repo", repository, "--body", value],
		{ encoding: "utf8" },
	);
	return result.status === 0
		? undefined
		: (result.stderr.trim().split("\n").at(-1) ?? "gh variable set failed");
}
