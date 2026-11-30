import {
	forgetConfig,
	loadHost,
	saveWorkspaceBinding,
} from "@telos/control-plane";
import { parseArgs } from "../args.ts";
import type { Command } from "../index.ts";

export const host: Command = {
	name: "workspace",
	aliases: ["host"],
	summary:
		"The AWS account Telos lives in, holding state, secrets, and the console: status | connect aws --region <r> [--profile p]",
	async run({ root, args }) {
		const { flags, positionals } = parseArgs(args);
		const [subcommand, kind] = positionals;
		switch (subcommand) {
			case "status": {
				const current = await loadHost(root);
				console.log(`host: ${current.describe()}`);
				for (const check of await current.check())
					console.log(
						`  ${check.ok ? "✓" : "✗"} ${check.name}: ${check.detail}`,
					);
				return;
			}
			case "connect": {
				if (kind !== "aws")
					throw new Error(
						"Usage: telos workspace connect aws --region <region> [--profile <name>]",
					);
				const region = flags.region;
				if (!region) throw new Error("--region is required");
				const { connectAwsHost } = await import("@telos/provider-aws");
				const result = await connectAwsHost({
					region,
					...(flags.profile ? { profile: flags.profile } : {}),
				});
				for (const step of result.steps)
					console.log(`  ${step.created ? "created" : "exists "} ${step.name}`);
				await saveWorkspaceBinding(
					root,
					{
						account: result.account,
						region: result.region,
						bucket: result.bucket,
						kmsAlias: result.kmsAlias,
						...(flags.profile ? { profile: flags.profile } : {}),
					},
					flags.force === "true",
				);
				forgetConfig(root);
				console.log("  saved .telos/workspace.json");
				console.log(
					`connected: AWS account ${result.account} (${result.region}), bucket ${result.bucket}`,
				);
				console.log(
					"next: sign in to Telos Console (`telos login`) and connect your workspace",
				);
				return;
			}
			default:
				throw new Error(
					"Usage: telos workspace <status | connect aws --region <region>>",
				);
		}
	},
};
