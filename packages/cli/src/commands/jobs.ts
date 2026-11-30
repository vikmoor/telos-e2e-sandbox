import type { ControlRequest } from "telos/internal/control";
import { parseArgs } from "../args.ts";
import type { Command } from "../index.ts";
import { dispatch, printInvocation } from "../invocation.ts";

export const jobs: Command = {
	name: "jobs",
	summary:
		"Inspect background jobs: list [--failed] | inspect <id> | retry <id> | drain | prune --before <ISO-date>",
	async run({ root, args }) {
		try {
			const { flags, positionals } = parseArgs(args);
			const [action, id] = positionals;
			let request: ControlRequest;
			if (action === "list")
				request = {
					action: "jobs.list",
					...(flags.failed ? { status: "failed" as const } : {}),
				};
			else if ((action === "inspect" || action === "retry") && id)
				request = { action: `jobs.${action}`, id };
			else if (action === "drain") request = { action: "jobs.drain" };
			else if (action === "prune" && flags.before)
				request = { action: "jobs.prune", before: Date.parse(flags.before) };
			else
				throw new Error(
					"Usage: telos jobs list [--failed] | inspect <id> | retry <id> | drain | prune --before <ISO-date> [--env <name>]",
				);
			printInvocation(await dispatch(root, flags.stage, request));
		} catch (error) {
			printInvocation({
				ok: false,
				kind: "failed",
				error: {
					code: "jobs_failed",
					message: error instanceof Error ? error.message : String(error),
				},
			});
		}
	},
};
