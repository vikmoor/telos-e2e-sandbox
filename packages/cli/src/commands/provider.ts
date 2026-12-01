import { parseArgs } from "../args.ts";
import { consoleReader, printConsole, projectPath } from "../console-client.ts";
import type { Command } from "../index.ts";

const usage =
	"Usage: telos provider list [--env <name>] [--workspace <slug>] [--project <name>]";

export const provider: Command = {
	name: "provider",
	summary: "Show local placement or inspect a hosted environment's providers",
	help: usage,
	async run({ root, args }) {
		const { flags, positionals } = parseArgs(args);
		if (positionals.length !== 1 || positionals[0] !== "list" || flags.set)
			throw new Error(
				`${usage}. Check hosted providers and manage credentials in Telos Console. Use telos doctor for local preflight.`,
			);
		if (
			!flags.workspace &&
			!flags.project &&
			(!flags.stage || flags.stage === "local")
		) {
			console.log("local: built-in local provider");
			return;
		}
		if (!flags.stage || flags.stage === "local" || flags.stage === "true")
			throw new Error("Specify a hosted environment with --env.");
		const client = consoleReader(flags.workspace);
		const path = `${projectPath(root, flags.project)}/environments/${encodeURIComponent(flags.stage)}`;
		printConsole(await client.get(`${path}/application`));
	},
};
