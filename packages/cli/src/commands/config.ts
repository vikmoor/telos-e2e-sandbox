import { parseArgs } from "../args.ts";
import { consoleReader, printConsole, projectPath } from "../console-client.ts";
import type { Command } from "../index.ts";

const usage =
	"Usage: telos config show [--workspace <slug>] [--project <name>]";

export const config: Command = {
	name: "config",
	summary: "Show the environment settings managed in Telos Console",
	help: usage,
	async run({ root, args }) {
		const { flags, positionals } = parseArgs(args);
		if (positionals.length !== 1 || positionals[0] !== "show")
			throw new Error(`${usage}. Change hosted settings in Telos Console.`);
		const client = consoleReader(flags.workspace);
		printConsole(
			await client.get(`${projectPath(root, flags.project)}/config`),
		);
	},
};
