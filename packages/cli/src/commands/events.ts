import type { ControlRequest } from "telos/internal/control";
import { parseArgs } from "../args.ts";
import type { Command } from "../index.ts";
import { dispatch, printInvocation } from "../invocation.ts";

const usage =
	"telos events list [--topic <name>] [--failed] [--limit <count>] | deliveries [subscription] [--limit <count>] | inspect <event-id> [--subscription <name>] | retry <delivery-id> [--subscription <name>] | discard <delivery-id> [--subscription <name>] | replay <event-id> <subscription> | prune | drain [subscription]";

export const events: Command = {
	name: "events",
	summary: "Inspect, retry, replay, and drain event deliveries",
	help: `Usage: ${usage} [--stage <name>]`,
	async run({ root, args }) {
		try {
			const { flags, positionals } = parseArgs(args);
			const [action, id, subscription] = positionals;
			let request: ControlRequest;
			if (action === "list")
				request = {
					action: "events.list",
					...(flags.topic ? { topic: flags.topic } : {}),
					...(flags.failed === "true" ? { failed: true } : {}),
					...(flags.limit ? { limit: Number(flags.limit) } : {}),
				};
			else if (action === "deliveries")
				request = {
					action: "events.deliveries",
					...(id || flags.subscription
						? { subscription: id || flags.subscription }
						: {}),
					...(flags.limit ? { limit: Number(flags.limit) } : {}),
				};
			else if (
				(action === "inspect" || action === "retry" || action === "discard") &&
				id
			)
				request = {
					action: `events.${action}`,
					id,
					...(flags.subscription ? { subscription: flags.subscription } : {}),
				};
			else if (action === "replay" && id && subscription)
				request = { action: "events.replay", id, subscription };
			else if (action === "drain")
				request = {
					action: "events.drain",
					...(id || flags.subscription
						? { subscription: id || flags.subscription }
						: {}),
				};
			else if (action === "prune") request = { action: "events.prune" };
			else throw new Error(`Usage: ${usage} [--stage <name>]`);
			printInvocation(await dispatch(root, flags.stage, request));
		} catch (error) {
			printInvocation({
				ok: false,
				kind: "failed",
				error: {
					code: "events_failed",
					message: error instanceof Error ? error.message : String(error),
				},
			});
		}
	},
};
