import * as clack from "@clack/prompts";
import { buildCatalog, generate } from "@telos/compiler";
import {
	assignProviders,
	loadConfig,
	loadHost,
	requiredSecrets,
	stageConfig,
	stageShape,
} from "@telos/control-plane";
import { parseArgs } from "../args.ts";
import { doctor, renderDoctor } from "../doctor.ts";
import type { Command } from "../index.ts";

const interactive = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

function bail(value: unknown): asserts value is string | boolean {
	if (clack.isCancel(value)) {
		clack.cancel("Setup cancelled.");
		process.exit(1);
	}
}

export const setup: Command = {
	name: "setup",
	summary: "Set up local secrets and run preflight checks",
	help: "Usage: telos setup [--yes] [--deploy]",
	async run({ root, args }) {
		const { flags } = parseArgs(args);
		const stage = "local";
		if (
			(flags.stage && flags.stage !== stage) ||
			(flags.host && flags.host !== "local") ||
			(flags.provider && flags.provider !== "local") ||
			flags.previews !== undefined ||
			flags.database !== undefined
		)
			throw new Error(
				"Setup only supports the built-in local environment. Manage hosted environments, previews, and resources in Telos Console.",
			);
		if (interactive()) clack.intro("Set up local development");
		const say = (message: string) =>
			interactive() ? clack.log.step(message) : console.log(message);

		say("host: this machine (.telos/)");

		// Stage
		const { manifest } = generate(root);
		const catalog = buildCatalog(root, manifest);
		// Secrets
		const host = await loadHost(root, stage);
		const shape = stageShape(catalog, stage);
		const entry = stageConfig(await loadConfig(root, { stage: stage }), stage);
		const assignments = assignProviders(entry, shape);
		const missing: string[] = [];
		const { dns } = entry;
		for (const name of requiredSecrets(shape, assignments, dns)) {
			if (
				(await host.secrets.get(shape.application, stage, name)) === undefined
			)
				missing.push(name);
		}
		if (missing.length > 0 && interactive()) {
			clack.log.info(`Stage "${stage}" needs ${missing.length} secret(s)`);
			for (const name of missing) {
				const value = await clack.password({
					message: name,
					validate: (input) => (input ? undefined : "Required"),
				});
				bail(value);
				await host.secrets.set(shape.application, stage, name, String(value));
			}
			say(`stored ${missing.length} secret(s) on ${host.describe()}`);
		} else if (missing.length > 0) {
			say(
				`missing secrets for stage ${stage}: ${missing.join(", ")}; set each with: telos secret set --env ${stage} <Name>`,
			);
		}

		// Doctor
		const report = await doctor(root, stage, manifest);
		if (interactive()) clack.note(renderDoctor(report), "preflight");
		else console.log(renderDoctor(report));
		if (!report.ok) {
			if (interactive())
				clack.outro(
					"Not ready yet; fix the items above and rerun telos setup or telos doctor.",
				);
			else console.log("not ready");
			process.exitCode = 1;
			return;
		}

		let deployNow = flags.deploy === "true";
		if (!deployNow && interactive() && flags.yes !== "true") {
			const go = await clack.confirm({
				message: "Deploy locally now?",
				initialValue: false,
			});
			bail(go);
			deployNow = Boolean(go);
		}
		if (deployNow) {
			const { deploy } = await import("./deploy.ts");
			await deploy.run({ root, args: ["--env", stage], generated: manifest });
		}
		const next = deployNow
			? "telos serve --env local"
			: "telos deploy --env local";
		if (interactive()) clack.outro(`Ready. Next: ${next}`);
		else console.log(`ready: ${next}`);
	},
};
