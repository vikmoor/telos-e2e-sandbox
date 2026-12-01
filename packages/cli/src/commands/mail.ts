import { parseArgs } from "../args.ts";
import type { Command } from "../index.ts";
import { dispatch, printInvocation } from "../invocation.ts";

const usage =
	"Usage: telos mail inspect <mailer> <receipt-id> [--stage <name>]";

export const mail: Command = {
	name: "mail",
	summary: "Inspect an email receipt and its retry status",
	help: usage,
	async run({ root, args }) {
		try {
			const { flags, positionals } = parseArgs(args);
			const [action, mailer, id, extra] = positionals;
			if (action !== "inspect" || !mailer || !id || extra)
				throw new Error(usage);
			printInvocation(
				await dispatch(root, flags.stage, {
					action: "mail.inspect",
					mailer,
					id,
				}),
			);
		} catch (error) {
			printInvocation({
				ok: false,
				kind: "failed",
				error: {
					code: "mail_failed",
					message: error instanceof Error ? error.message : String(error),
				},
			});
		}
	},
};
