import * as clack from "@clack/prompts";
import { generate } from "@telos/compiler";
import {
	confirmTarget,
	destroyStage,
	loadConfig,
	loadHost,
	readPlan,
	removalSubject,
	stageTarget,
} from "@telos/control-plane";
import { instancesOf, removedWithOwner } from "telos/platform";
import { parseArgs } from "../args.ts";
import {
	requireLocalOrConsole,
	runnerSnapshot,
	runnerTarget,
} from "../console-runner.ts";
import type { Command } from "../index.ts";

export const destroy: Command = {
	name: "destroy",
	summary:
		"Tear down an environment's application: --env <name> [--yes]. Its resources stay; a preview's own are removed with it",
	async run({ root, args }) {
		const { flags } = parseArgs(args);
		const stage = flags.stage;
		if (!stage) throw new Error("Usage: telos destroy --env <name> [--yes]");
		// A fresh checkout has no plan.json; the project's name is enough to find the receipt on the host.
		const application =
			readPlan(root, stage)?.application ?? generate(root).manifest.app.name;
		await requireLocalOrConsole(root, stage);
		const host = await loadHost(root, stage);
		// A console run removes the target the console resolved, checked against the records.
		const given = runnerTarget("destroy");
		const config = await loadConfig(root, { stage });
		// What destroyStage removes: a preview whose name a configured environment took is the preview.
		const target = given
			? await confirmTarget(config, host, application, stage, given, "remove")
			: await stageTarget(
					config,
					host,
					application,
					stage,
					undefined,
					"remove",
				);
		const remove = () =>
			destroyStage({
				root,
				stage,
				...(given ? { target: given, attempt: runnerSnapshot()?.runId } : {}),
				log: (message) => console.log(`  ${message}`),
			});
		// What there is to remove, shown before asking. Only `destroyStage` decides and finishes the
		// removal, reading it again: a console run's removal of something not there is its to complete.
		const subject = await removalSubject({
			host,
			project: application,
			stage,
			target,
			...(given ? { given } : {}),
		});
		if (subject.kind === "absent") {
			await remove();
			return;
		}
		const { receipt, record, instances: all } = subject;
		console.log(
			receipt
				? `stage ${stage} (${receipt.provider}), deployed ${receipt.deployedAt}`
				: record
					? `preview ${stage} of ${record.environment}, never deployed`
					: target.kind === "preview"
						? `preview ${stage}, without its record: only its resource instances are left`
						: `stage ${stage}, whose deploys never completed`,
		);
		for (const runtime of receipt?.runtimes ?? [])
			console.log(
				`  runtime ${runtime.name}${runtime.url ? `  ${runtime.url}` : ""}`,
			);
		for (const instance of instancesOf(all, target))
			console.log(
				removedWithOwner(instance)
					? `  ${instance.kind} ${instance.name}  (removed with it; all data will be lost)`
					: `  ${instance.kind} ${instance.name}  (kept: a resource of its own)`,
			);
		for (const app of receipt?.webApps ?? [])
			console.log(`  web app ${app.name}${app.url ? `  ${app.url}` : ""}`);
		if (flags.yes !== "true") {
			if (!process.stdin.isTTY)
				throw new Error("Pass --yes to destroy without a prompt.");
			const go = await clack.confirm({
				message: `Destroy stage "${stage}"? This cannot be undone.`,
				initialValue: false,
			});
			if (clack.isCancel(go) || !go) {
				console.log("kept");
				return;
			}
		}
		await remove();
		console.log(`destroyed stage ${stage}`);
	},
};
