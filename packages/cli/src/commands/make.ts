import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { generate, planOperationScaffold } from "@telos/compiler";
import type { Command } from "../index.ts";

const usage = "Usage: telos make <query|command> <module.operation>";

export const make: Command = {
	name: "make",
	summary:
		"Scaffold an operation and test, e.g. telos make query notes.listRecent",
	help: usage,
	async run({ root, args }) {
		const [mode, address] = args;
		if (
			args.length !== 2 ||
			(mode !== "query" && mode !== "command") ||
			!address
		)
			throw new Error(usage);
		const plan = planOperationScaffold(root, mode, address);
		const files = [plan.operation, plan.test];
		const app = realpathSync(root);
		const insideApp = (path: string): boolean =>
			path === app || path.startsWith(`${app}${sep}`);
		if (!insideApp(realpathSync(plan.module.path)))
			throw new Error("Module source must stay inside the application.");
		for (const { path } of files) {
			if (existsSync(path))
				throw new Error(`File already exists: ${relative(root, path)}`);
			let parent = dirname(path);
			while (!existsSync(parent)) parent = dirname(parent);
			if (!insideApp(realpathSync(parent)))
				throw new Error(
					`Scaffold path must stay inside the application: ${relative(root, path)}`,
				);
		}
		const created: typeof files = [];
		let registered = false;
		const lock = join(app, ".telos", "make.lock");
		mkdirSync(dirname(lock), { recursive: true });
		try {
			mkdirSync(lock);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST")
				throw new Error(
					"Another scaffold is in progress. If it was interrupted, remove the empty .telos/make.lock directory and retry.",
				);
			throw error;
		}
		try {
			if (readFileSync(plan.module.path, "utf8") !== plan.module.original)
				throw new Error(
					"Module source changed while scaffolding. Run telos make again.",
				);
			for (const file of files) {
				mkdirSync(dirname(file.path), { recursive: true });
				writeFileSync(file.path, file.content, { flag: "wx" });
				created.push(file);
			}
			if (readFileSync(plan.module.path, "utf8") !== plan.module.original)
				throw new Error(
					"Module source changed while scaffolding. Run telos make again.",
				);
			if (plan.module.content !== plan.module.original) {
				writeFileSync(plan.module.path, plan.module.content);
				registered = true;
			}
			generate(root);
		} catch (error) {
			if (
				registered &&
				readFileSync(plan.module.path, "utf8") === plan.module.content
			)
				writeFileSync(plan.module.path, plan.module.original);
			for (const file of created) {
				if (
					existsSync(file.path) &&
					readFileSync(file.path, "utf8") === file.content
				)
					rmSync(file.path);
			}
			throw error;
		} finally {
			rmdirSync(lock);
		}
		console.log(`Created ${mode} ${address}`);
		for (const file of files)
			console.log(`  wrote ${relative(root, file.path)}`);
		console.log(
			registered
				? `  registered in ${relative(root, plan.module.path)} and regenerated clients`
				: "  discovered the operation and regenerated clients",
		);
	},
};
