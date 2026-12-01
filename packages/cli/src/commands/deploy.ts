import { relative } from "node:path";
import { buildCatalog, generate } from "@telos/compiler";
import { deployStage, stageDirectory } from "@telos/control-plane";
import { readSourceIdentity } from "telos/platform";
import { parseArgs } from "../args.ts";
import {
	buildDirectory,
	readBuildManifest,
	build as runBuild,
} from "../build.ts";
import {
	requireLocalOrConsole,
	runnerSnapshot,
	runnerTarget,
} from "../console-runner.ts";
import type { Command } from "../index.ts";

export const deploy: Command = {
	name: "deploy",
	summary: "Build and deploy the local environment: --env local [--no-build]",
	help: "Usage: telos deploy --env local [--no-build]",
	async run({ root, args, generated }) {
		const { flags } = parseArgs(args);
		const stage = flags.stage;
		if (!stage) throw new Error("Usage: telos deploy --env local [--no-build]");
		requireLocalOrConsole(stage, flags.from);
		const manifest = generated ?? generate(root).manifest;
		const snapshot = runnerSnapshot();
		const source = readSourceIdentity(snapshot?.source);
		// A console run's target, as the console resolved it: deployed as given.
		const target = runnerTarget("deploy");
		const origin =
			flags.origin === "pr" ||
			flags.origin === "branch" ||
			flags.origin === "manual"
				? flags.origin
				: undefined;
		const { catalog, manifest: build } =
			flags["no-build"] === "true"
				? {
						catalog: buildCatalog(root, manifest),
						manifest: readBuildManifest(root),
					}
				: await runBuild(root, manifest);
		const receipt = await deployStage({
			root,
			stage,
			catalog,
			build,
			buildDirectory: buildDirectory(root),
			...(snapshot
				? {
						execution: {
							runId: snapshot.runId,
							commit: snapshot.sha,
							documentRevision: snapshot.configRevision,
							...(snapshot.settingsRevision !== undefined
								? { settingsRevision: snapshot.settingsRevision }
								: {}),
						},
					}
				: {}),
			log: (message) => console.log(`  ${message}`),
			...(target ? { target } : {}),
			...(flags.from ? { from: flags.from } : {}),
			...(flags.ttl ? { ttl: flags.ttl } : {}),
			...(origin ? { origin } : {}),
			...(flags.number ? { number: Number(flags.number) } : {}),
			...(flags.sha ? { sha: flags.sha } : {}),
			...(flags.branch ? { branch: flags.branch } : {}),
			// Where a console run's code is from, which a preview it creates records.
			...(source ? { source } : {}),
		});
		console.log(
			`deployed ${receipt.application} to ${stage} via ${receipt.provider}`,
		);
		for (const runtime of receipt.runtimes)
			console.log(
				`  runtime ${runtime.name}${runtime.url ? `  ${runtime.url}` : ""}`,
			);
		for (const app of receipt.webApps)
			console.log(`  web app ${app.name}${app.url ? `  ${app.url}` : ""}`);
		const base = target?.kind === "preview" ? target.environment : flags.from;
		if (base) console.log(`  preview of ${base}`);
		console.log(
			`  receipt ${relative(root, stageDirectory(root, stage))}/receipt.json`,
		);
	},
};
