import { readFile } from "node:fs/promises";
import type { ControlRequest } from "telos/internal/control";
import { parseArgs } from "../args.ts";
import type { Command } from "../index.ts";
import { dispatch, printInvocation } from "../invocation.ts";

export const invoke: Command = {
	name: "invoke",
	summary:
		"Invoke an operation: <module.operation> --input <file|-> [--background] [--env <name>]",
	async run({ root, args }) {
		try {
			const { flags, positionals } = parseArgs(args);
			const operation = positionals[0];
			if (flags.help && !operation) {
				console.log(
					"telos invoke --list | <module.operation> [--help] [--input <file|->] [--background] [--key <submission-key>] [--env <name>]",
				);
				return;
			}
			let request: ControlRequest;
			if (flags.list) request = { action: "list" };
			else if (!operation)
				throw new Error("Provide module.operation or --list.");
			else if (flags.help) request = { action: "describe", operation };
			else {
				if (flags.key && !flags.background)
					throw new Error("--key requires --background.");
				let input: unknown;
				if (flags.input) {
					const text =
						flags.input === "-"
							? await new Response(Bun.stdin.stream()).text()
							: await readFile(flags.input, "utf8");
					input = JSON.parse(text);
				}
				request = {
					action: "invoke",
					operation,
					...(input === undefined ? {} : { input }),
					...(flags.background ? { background: true } : {}),
					...(flags.key ? { options: { key: flags.key } } : {}),
				};
			}
			printInvocation(await dispatch(root, flags.stage, request));
		} catch (error) {
			printInvocation({
				ok: false,
				kind: "failed",
				error: {
					code: "invocation_failed",
					message: error instanceof Error ? error.message : String(error),
				},
			});
		}
	},
};
