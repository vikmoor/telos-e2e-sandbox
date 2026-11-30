import {
	assignProviders,
	loadConfig,
	loadHost,
	readPlan,
	resolveScope,
	stageDirectory,
	stageSecrets,
} from "@telos/control-plane";
import { parseArgs } from "../args.ts";
import { buildDirectory } from "../build.ts";
import type { Command } from "../index.ts";

export const serve: Command = {
	name: "serve",
	summary:
		"Run a deployed environment in the foreground, when it runs on this machine: --env <name>",
	async run({ root, args }) {
		const { flags } = parseArgs(args);
		const stage = flags.stage;
		if (!stage) throw new Error("Usage: telos serve --env <name>");
		const plan = readPlan(root, stage);
		if (!plan)
			throw new Error(
				`Stage "${stage}" has no plan. Run \`telos deploy --stage ${stage}\` first.`,
			);
		const [loaded, host] = await Promise.all([
			loadConfig(root, { stage }),
			loadHost(root, stage),
		]);
		const scope = await resolveScope(loaded, host, plan.application, stage);
		const provider = scope.entry.provider;
		if (!provider.serve)
			throw new Error(`Provider "${provider.name}" cannot serve locally.`);
		const receipt = await host.records.getReceipt(plan.application, stage);
		if (!receipt)
			throw new Error(
				`Stage "${stage}" has no receipt. Run \`telos deploy --stage ${stage}\` first.`,
			);
		await provider.serve({
			root,
			stage,
			plan,
			receipt,
			buildDirectory: buildDirectory(root),
			stageDirectory: stageDirectory(root, stage),
			secrets: await stageSecrets(
				host,
				scope,
				plan,
				assignProviders(scope.entry, plan),
			),
			log: (message) => console.log(message),
		});
	},
};
