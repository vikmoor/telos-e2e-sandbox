import { parseArgs } from "../args.ts";
import type { Command } from "../index.ts";
import { createSandboxRuntime } from "../sandbox-runtime.ts";

export const sandbox: Command = {
	name: "sandbox",
	summary:
		"Start an in-memory playable sandbox UI with schema forms, frozen clock, job queue, live state, and Vitest export",
	async run({ root, args }) {
		const { flags } = parseArgs(args);
		const port = Number(flags.port ?? 4310);
		const hostname =
			typeof flags.host === "string" && flags.host !== "true"
				? flags.host
				: "0.0.0.0";
		const runtime = await createSandboxRuntime(root);
		const server = Bun.serve({
			hostname,
			port,
			fetch: (request) => runtime.fetch(request),
		});
		console.log(
			`telos sandbox (${runtime.descriptor.application}): http://localhost:${server.port}`,
		);
		console.log(
			"  in-memory PGlite · frozen TestClock · deterministic job queue · Ctrl+C to stop",
		);
		await new Promise<void>((resolveStop) => {
			const shutdown = async () => {
				await server.stop(true);
				await runtime.dispose();
				resolveStop();
			};
			process.once("SIGINT", () => void shutdown());
			process.once("SIGTERM", () => void shutdown());
		});
	},
};
