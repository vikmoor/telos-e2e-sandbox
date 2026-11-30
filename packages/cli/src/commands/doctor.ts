import { parseArgs } from "../args.ts";
import { renderDoctor, doctor as run } from "../doctor.ts";
import type { Command } from "../index.ts";

export const doctor: Command = {
	name: "doctor",
	summary:
		"Check everything a deploy needs: app, workspace, and with --env the environment's tooling, secrets, and databases",
	async run({ root, args }) {
		const { flags } = parseArgs(args);
		const report = await run(root, flags.stage);
		console.log(renderDoctor(report));
		console.log(report.ok ? "ready" : "not ready");
		if (!report.ok) process.exitCode = 1;
	},
};
