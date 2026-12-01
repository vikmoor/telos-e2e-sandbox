import { parseArgs } from "../args.ts";
import { consoleReader, printConsole } from "../console-client.ts";
import type { Command } from "../index.ts";

const usage = "Usage: telos workspace status [--workspace <slug>]";

export const workspace: Command = {
	name: "workspace",
	summary:
		"Show your signed-in Console workspace and its infrastructure settings",
	help: usage,
	async run({ args }) {
		const { flags, positionals } = parseArgs(args);
		if (positionals.length !== 1 || positionals[0] !== "status")
			throw new Error(`${usage}. Connect AWS accounts in Telos Console.`);
		const client = consoleReader(flags.workspace);
		// Resolve settings first: /me alone can fall back when a workspace is unknown.
		const settings = await client.get<Record<string, unknown>>(
			"/workspace/settings",
		);
		const me = await client.get<{
			readonly user: unknown;
			readonly activeWorkspace: unknown;
		}>("/me");
		printConsole({ user: me.user, workspace: me.activeWorkspace, ...settings });
	},
};
