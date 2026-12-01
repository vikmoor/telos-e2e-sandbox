import { parseArgs } from "../args.ts";
import { renderDoctor, doctor as run } from "../doctor.ts";
import type { Command } from "../index.ts";

export const doctor: Command = {
	name: "doctor",
	summary: "Check local app, tooling, secrets, and databases",
	async run({ root, args, generated }) {
		const { flags } = parseArgs(args);
		if (flags.stage && flags.stage !== "local") {
			throw new Error("Check hosted deployment readiness in Telos Console.");
		}
		const report = await run(root, "local", generated);
		console.log(renderDoctor(report));
		console.log(report.ok ? "ready" : "not ready");
		if (!report.ok) process.exitCode = 1;
	},
};
