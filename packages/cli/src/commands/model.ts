import { buildModel, renderModelMarkdown } from "@telos/compiler";
import { parseArgs } from "../args.ts";
import type { Command } from "../index.ts";
import { writeModelHtml } from "../model-html.ts";

export const model: Command = {
	name: "model",
	summary:
		"Show the current domain model as Markdown, JSON, or an interactive graph",
	help: "Usage: telos model [--json | --html [--out <path>]] [--no-http]",
	async run({ root, args }) {
		const { flags } = parseArgs(args);
		if (flags.diff !== undefined)
			throw new Error(
				"Use telos diff --against <git-ref> --domain to compare domain models.",
			);
		const json = flags.json === "true";
		const html = flags.html === "true" || typeof flags.out === "string";
		const includeHttp = flags["no-http"] !== "true";

		const current = buildModel(root);

		if (html) {
			writeModelHtml(
				root,
				current,
				flags.out === "true" ? undefined : flags.out,
			);
			return;
		}

		if (json) {
			console.log(JSON.stringify(current, null, "\t"));
			return;
		}
		process.stdout.write(renderModelMarkdown(current, { includeHttp }));
	},
};
