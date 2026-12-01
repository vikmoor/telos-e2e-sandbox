import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
	compileDesign,
	generate,
	generatedDirectory,
	loadStoryboardReport,
	pathAliases,
	renderStoryboardHtml,
	writeDesignArtifacts,
} from "@telos/compiler";
import { configDefaults } from "vitest/config";
import { startVitest } from "vitest/node";
import { computeGaps, exercisedEndpoints, renderGaps } from "../gaps.ts";
import type { Command } from "../index.ts";

const escapeRegExp = (value: string) =>
	value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

function extractFlagValue(
	args: readonly string[],
	flag: string,
): { readonly value: string | undefined; readonly rest: string[] } {
	const rest: string[] = [];
	let value: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (!arg) continue;
		if (arg === flag && args[i + 1] && !args[i + 1]?.startsWith("-")) {
			value = args[i + 1];
			i += 1;
			continue;
		}
		if (arg.startsWith(`${flag}=`)) {
			value = arg.slice(flag.length + 1);
			continue;
		}
		rest.push(arg);
	}
	return { value, rest };
}

export const test: Command = {
	name: "test",
	summary:
		"Regenerate, then run Vitest; --gaps reports declarations no test exercised; --design runs tests against isolated design artifacts; --storyboard records Command→Event→State traces to HTML",
	async run({ root, args }) {
		const design = args.includes("--design");
		const gaps = args.includes("--gaps");
		const storyboard = args.includes("--storyboard");
		const { value: outArg, rest: argsWithoutOut } = extractFlagValue(
			args,
			"--out",
		);
		if (design && gaps)
			throw new Error("--gaps cannot be combined with --design.");
		let manifest: ReturnType<typeof generate>["manifest"];
		let designDirectory: string | undefined;
		if (design) {
			const result = compileDesign(root);
			designDirectory = writeDesignArtifacts(root, result).directory;
			manifest = result.manifest;
			process.env.TELOS_GEN_DIR = ".telos/design";
		} else {
			manifest = generate(root).manifest;
		}
		process.env.NODE_ENV ??= "test";
		const coverageDirectory = join(
			root,
			".telos",
			"test",
			design ? "coverage-design" : "coverage",
		);
		if (gaps || design) {
			rmSync(coverageDirectory, { recursive: true, force: true });
			mkdirSync(coverageDirectory, { recursive: true });
			process.env.TELOS_COVERAGE_DIR = coverageDirectory;
		}
		const storyboardDirectory = join(root, ".telos", "test", "storyboards");
		if (storyboard) {
			rmSync(storyboardDirectory, { recursive: true, force: true });
			mkdirSync(storyboardDirectory, { recursive: true });
			process.env.TELOS_STORYBOARD_DIR = storyboardDirectory;
		}
		const config = ["vitest.config", "vite.config"]
			.flatMap((name) =>
				["ts", "mts", "cts", "js", "mjs", "cjs"].map(
					(extension) => `${name}.${extension}`,
				),
			)
			.map((name) => join(root, name))
			.find((path) => existsSync(path));
		const alias = [
			{
				find: /^~telos\//u,
				replacement: `${join(designDirectory ?? generatedDirectory(root), "~telos")}/`,
			},
			...pathAliases(root)
				.filter(({ prefix }) => prefix !== "~telos/")
				.map(({ prefix, directory }) => ({
					find: new RegExp(`^${escapeRegExp(prefix)}`),
					replacement: `${directory}/`,
				})),
		];
		const vitest = await startVitest(
			"test",
			argsWithoutOut.filter((arg) => !arg.startsWith("--")),
			{
				root,
				watch: false,
				config: config ?? false,
				...(config
					? {}
					: { exclude: [...configDefaults.exclude, "**/.telos/**"] }),
			},
			{ resolve: { alias } },
		);
		if (!vitest) throw new Error("Vitest failed to start.");
		await vitest.close();
		if (vitest.state.getCountOfFailedTests() > 0) {
			process.exitCode = 1;
			if (design) {
				const exercised = exercisedEndpoints(coverageDirectory);
				if (exercised.length > 0) {
					console.log(
						`\nFailing design tests exercised endpoint(s): ${exercised.join(", ")}`,
					);
				}
			}
		}
		if (gaps)
			console.log(`\n${renderGaps(computeGaps(manifest, coverageDirectory))}`);
		if (storyboard) {
			const report = loadStoryboardReport(storyboardDirectory, {
				root,
				application: manifest.app.name,
			});
			const htmlPath = outArg
				? resolve(root, outArg)
				: join(root, ".telos", "test", "storyboard.html");
			const jsonPath = join(root, ".telos", "test", "storyboard.json");
			mkdirSync(dirname(htmlPath), { recursive: true });
			writeFileSync(
				htmlPath,
				renderStoryboardHtml(report, { standalone: true }),
			);
			mkdirSync(dirname(jsonPath), { recursive: true });
			writeFileSync(jsonPath, `${JSON.stringify(report, null, "\t")}\n`);
			const fileCount = new Set(report.scenarios.map((s) => s.file)).size;
			console.log(
				`\nwrote ${relative(root, htmlPath)} (${report.scenarios.length} scenario${report.scenarios.length === 1 ? "" : "s"} across ${fileCount} file${fileCount === 1 ? "" : "s"})`,
			);
		}
	},
};
