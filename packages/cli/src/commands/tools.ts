import type { Command } from "../index.ts";
import { allTools, firstStrategy, installTool } from "../tools.ts";

export const tools: Command = {
	name: "tools",
	summary: "Tooling telos relies on: list | install <name>",
	async run({ args }) {
		const [subcommand, name] = args;
		const known = await allTools();
		switch (subcommand) {
			case "list":
			case undefined: {
				for (const tool of known) {
					const status = await tool.detect();
					const strategy = firstStrategy(tool);
					const how = tool.install
						? "managed by telos"
						: strategy?.command
							? `via ${strategy.label}`
							: "manual";
					console.log(
						`  ${status.installed ? "✓" : "○"} ${tool.name.padEnd(9)} ${status.detail}${status.installed ? "" : `  (${how})`}`,
					);
					console.log(`             ${tool.purpose}`);
				}
				return;
			}
			case "install": {
				const tool = known.find((candidate) => candidate.name === name);
				if (!tool)
					throw new Error(
						`Unknown tool "${name}". Known: ${known.map((candidate) => candidate.name).join(", ")}`,
					);
				const result = await installTool(tool, (message) =>
					console.log(`  ${message}`),
				);
				console.log(
					result.ok
						? `  ✓ ${tool.name}: ${result.detail}`
						: `  ✗ ${tool.name}: ${result.detail}`,
				);
				if (!result.ok) process.exitCode = 1;
				return;
			}
			default:
				throw new Error("Usage: telos tools <list | install <name>>");
		}
	},
};
