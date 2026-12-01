import { parseArgs } from "../args.ts";
import { consoleReader, printConsole } from "../console-client.ts";
import type { Command } from "../index.ts";

const usage = "Usage: telos connection list [--workspace <slug>]";

export const connection: Command = {
	name: "connection",
	summary: "List provider connections in Telos Console",
	help: usage,
	async run({ args }) {
		const { flags, positionals } = parseArgs(args);
		if (positionals.length !== 1 || positionals[0] !== "list")
			throw new Error(
				`${usage}. Manage provider credentials in Telos Console.`,
			);
		printConsole(await consoleReader(flags.workspace).get("/connections"));
	},
};
