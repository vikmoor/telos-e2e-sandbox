import type { ControlRequest } from "telos/internal/control";
import { parseArgs } from "../args.ts";
import type { Command } from "../index.ts";
import { dispatch, printInvocation } from "../invocation.ts";

const usage =
	"Usage: telos schedules list | inspect [id] [--limit <count>] | run <id> | preview <id> --from <ISO-date> --to <ISO-date> | backfill <id> --from <ISO-date> --to <ISO-date> [--stage <name>]";

export const schedules: Command = {
	name: "schedules",
	summary: "List schedules, inspect occurrences, run now, or backfill",
	help: usage,
	async run({ root, args }) {
		try {
			const { flags, positionals } = parseArgs(args);
			const [action, schedule] = positionals;
			let request: ControlRequest;
			if (action === "list") request = { action: "schedules.list" };
			else if (action === "run" && schedule)
				request = { action: "schedules.run", schedule };
			else if (action === "inspect")
				request = {
					action: "schedules.inspect",
					...(schedule === undefined ? {} : { schedule }),
					...(flags.limit === undefined ? {} : { limit: Number(flags.limit) }),
				};
			else if (
				(action === "preview" || action === "backfill") &&
				schedule &&
				flags.from &&
				flags.to
			) {
				const from = Date.parse(flags.from);
				const to = Date.parse(flags.to);
				if (!Number.isFinite(from) || !Number.isFinite(to))
					throw new Error(usage);
				request = { action: `schedules.${action}`, schedule, from, to };
			} else throw new Error(usage);
			printInvocation(await dispatch(root, flags.stage, request));
		} catch (error) {
			printInvocation({
				ok: false,
				kind: "failed",
				error: {
					code: "schedules_failed",
					message: error instanceof Error ? error.message : String(error),
				},
			});
		}
	},
};
