import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import {
	buildModel,
	diffModels,
	renderModelDiffMarkdown,
	renderModelHtml,
	renderModelMarkdown,
} from "@telos/compiler";
import { parseArgs } from "../args.ts";
import type { Command } from "../index.ts";

function buildModelAtRef(root: string, ref: string) {
	const gitRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
		cwd: root,
		encoding: "utf8",
	}).trim();
	const relApp = relative(gitRoot, resolve(root));
	const scratch = mkdtempSync(join(tmpdir(), "telos-model-ref-"));
	try {
		execFileSync(
			"git",
			["worktree", "add", "--detach", "--quiet", scratch, ref],
			{
				cwd: gitRoot,
				stdio: "pipe",
			},
		);
		const rootNodeModules = join(gitRoot, "node_modules");
		if (
			existsSync(rootNodeModules) &&
			!existsSync(join(scratch, "node_modules"))
		) {
			symlinkSync(rootNodeModules, join(scratch, "node_modules"), "dir");
		}
		const appDir = relApp ? join(scratch, relApp) : scratch;
		const appNodeModules = join(root, "node_modules");
		if (
			relApp &&
			existsSync(appNodeModules) &&
			!existsSync(join(appDir, "node_modules"))
		) {
			symlinkSync(appNodeModules, join(appDir, "node_modules"), "dir");
		}
		return buildModel(appDir);
	} finally {
		try {
			execFileSync("git", ["worktree", "remove", "--force", scratch], {
				cwd: gitRoot,
				stdio: "pipe",
			});
		} catch {
			// Best-effort worktree cleanup; always remove scratch directory below.
		}
		rmSync(scratch, { recursive: true, force: true });
	}
}

export const model: Command = {
	name: "model",
	summary:
		"Project the application's high-level domain model; --json prints JSON, --html renders an interactive graph, --diff <ref> diffs against git",
	async run({ root, args }) {
		const { flags } = parseArgs(args);
		const json = flags.json === "true";
		const html = flags.html === "true" || typeof flags.out === "string";
		const outPath =
			typeof flags.out === "string" && flags.out !== "true"
				? resolve(root, flags.out)
				: undefined;
		const includeHttp = flags["no-http"] !== "true";
		const diffRef =
			typeof flags.diff === "string" && flags.diff !== "true"
				? flags.diff
				: flags.diff === "true"
					? "HEAD"
					: undefined;

		const current = buildModel(root);

		if (html) {
			const diff = diffRef
				? diffModels(buildModelAtRef(root, diffRef), current, diffRef)
				: undefined;
			const rendered = renderModelHtml(current, {
				...(diff ? { diff } : {}),
				standalone: true,
			});
			if (outPath) {
				mkdirSync(dirname(outPath), { recursive: true });
				writeFileSync(outPath, rendered);
				console.log(`wrote ${relative(root, outPath)}`);
			} else {
				process.stdout.write(rendered);
			}
			return;
		}

		if (diffRef) {
			const baseline = buildModelAtRef(root, diffRef);
			const diff = diffModels(baseline, current, diffRef);
			if (json) {
				console.log(JSON.stringify(diff, null, "\t"));
			} else {
				process.stdout.write(renderModelDiffMarkdown(diff));
			}
			return;
		}

		if (json) {
			console.log(JSON.stringify(current, null, "\t"));
			return;
		}
		process.stdout.write(renderModelMarkdown(current, { includeHttp }));
	},
};
