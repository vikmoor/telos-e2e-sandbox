import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { APP_FILE } from "@telos/compiler";
import { gitRoot } from "./git.ts";

export function comparisonRef(value: string | undefined): string | undefined {
	if (value === "" || value === "true")
		throw new Error("Provide a Git ref with --against <git-ref>.");
	return value;
}

/** Compile tracked source with the installed toolchain, leaving the checkout in place. */
export function withGitRevision<T>(
	root: string,
	ref: string,
	read: (root: string) => T,
): { readonly commit: string; readonly value: T } {
	root = realpathSync(root);
	const gitTop = gitRoot(root);
	if (!gitTop)
		throw new Error("Comparing revisions requires a Git repository.");
	const repository = realpathSync(gitTop);
	const run = (command: string, args: string[]) => {
		const result = spawnSync(command, args, {
			cwd: repository,
			encoding: "utf8",
		});
		if (result.status !== 0)
			throw new Error(result.error?.message ?? result.stderr.trim());
		return result.stdout.trim();
	};
	let commit: string;
	try {
		commit = run("git", [
			"rev-parse",
			"--verify",
			"--end-of-options",
			`${ref}^{commit}`,
		]);
	} catch {
		throw new Error(
			`Cannot resolve Git ref "${ref}" to a local commit. Fetch it if needed.`,
		);
	}
	const scratch = mkdtempSync(join(tmpdir(), "telos-baseline-"));
	try {
		const archive = join(scratch, "source.tar");
		run("git", ["archive", "--format=tar", `--output=${archive}`, commit]);
		const checkout = join(scratch, "tree");
		mkdirSync(checkout);
		const tree = realpathSync(checkout);
		run("tar", ["-xf", archive, "-C", tree]);
		const insideTree = (path: string): boolean => {
			const rel = relative(tree, realpathSync(path));
			return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
		};
		const app = join(tree, relative(repository, root));
		if (!existsSync(join(app, APP_FILE)))
			throw new Error(
				`The revision has no ${APP_FILE} at ${relative(repository, root) || "."}.`,
			);
		if (!insideTree(join(app, APP_FILE)))
			throw new Error(`${APP_FILE} points outside the revision.`);
		for (let directory = root; ; directory = dirname(directory)) {
			const installed = join(directory, "node_modules");
			const destination = join(
				tree,
				relative(repository, directory),
				"node_modules",
			);
			if (
				insideTree(dirname(destination)) &&
				existsSync(installed) &&
				!existsSync(destination)
			)
				symlinkSync(installed, destination, "junction");
			if (directory === repository) break;
		}
		return { commit, value: read(app) };
	} catch (error) {
		throw new Error(
			`Could not compile baseline ${ref} (${commit.slice(0, 12)}) with the installed toolchain. ${error instanceof Error ? error.message : String(error)}`,
		);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}
