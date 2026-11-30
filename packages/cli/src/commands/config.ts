import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCatalog, generate } from "@telos/compiler";
import {
	configSource,
	forgetConfig,
	loadConfigFile,
	loadHost,
	materializeConfig,
	stageShape,
} from "@telos/control-plane";
import {
	type ComponentNames,
	type ConfigDocument,
	type Host,
	retiredSettingProblems,
	type StoredConfigDocument,
	upgradeConfigDocument,
	validateConfigDocument,
} from "telos/platform";
import { parseArgs } from "../args.ts";
import type { Command } from "../index.ts";

const USAGE = "Usage: telos config <show | set <file.json> | edit>";

const EMPTY: ConfigDocument = { version: 5, environments: {} };

/** What the application declares, by name, so documents can be upgraded and checked against it. */
function declared(root: string): ComponentNames {
	const { manifest } = generate(root);
	const shape = stageShape(buildCatalog(root, manifest), "check");
	return {
		runtimes: shape.runtimes.map((runtime) => runtime.name),
		databases: shape.databases.map((database) => database.name),
		webApps: shape.webApps.map((app) => app.name),
	};
}

/** Check a document the way deploy would: structure first, placements against what the app declares, then every provider actually constructs. */
async function check(root: string, document: unknown): Promise<ConfigDocument> {
	const { manifest } = generate(root);
	const shape = stageShape(buildCatalog(root, manifest), "check");
	const names = declared(root);
	const problems = [
		...retiredSettingProblems(document),
		...validateConfigDocument(document, names),
	];
	if (problems.length > 0)
		throw new Error(`Not saved:\n- ${problems.join("\n- ")}`);
	const upgraded = upgradeConfigDocument(document, names) as ConfigDocument;
	await materializeConfig(upgraded, {
		project: shape.application,
		root,
		names,
		host: await loadHost(root),
	});
	return upgraded;
}

/** Store `document` over the one read before it was made (`stored`); refused when it changed meanwhile. */
async function saveConfig(
	host: Host,
	application: string,
	document: ConfigDocument,
	stored: StoredConfigDocument | undefined,
): Promise<void> {
	const saved = await host.records.putConfigIfUnchanged(
		application,
		{ ...document, updatedAt: new Date().toISOString() },
		stored,
	);
	if (!saved)
		throw new Error(
			`Not saved: the config document for ${application} changed meanwhile. Run the command again.`,
		);
}

export const config: Command = {
	name: "config",
	summary:
		"The environments the workspace keeps for this app, with their branches and previews: show | set <file.json> | edit (in $EDITOR)",
	async run({ root, args }) {
		const { positionals } = parseArgs(args);
		const [subcommand, target] = positionals;
		const application = generate(root).manifest.app.name;
		const file = await loadConfigFile(root);
		const host = await loadHost(root);
		const source = await configSource(root);
		if (host.name !== "local" && subcommand !== "show")
			throw new Error("Hosted configuration is managed in Telos Console.");
		switch (subcommand) {
			case "show": {
				if (source === "file") {
					console.log(
						`environments come from telos.config.ts (${Object.keys(file?.environments ?? {}).join(", ")}); the workspace's document, if any, is ignored`,
					);
				}
				const document = await host.records.getConfig(application);
				console.log(
					document
						? JSON.stringify(
								upgradeConfigDocument(document, declared(root)),
								null,
								"\t",
							)
						: `no config document for ${application} on ${host.describe()}`,
				);
				return;
			}
			case "set": {
				if (!target) throw new Error(USAGE);
				const stored = await host.records.getConfig(application);
				const document = await check(
					root,
					JSON.parse(readFileSync(target, "utf8")),
				);
				await saveConfig(host, application, document, stored);
				forgetConfig(root);
				console.log(`saved config for ${application} on ${host.describe()}`);
				if (source === "file")
					console.log(
						"note: telos.config.ts still declares environments and takes precedence",
					);
				return;
			}
			case "edit": {
				const editor = process.env.VISUAL ?? process.env.EDITOR;
				if (!editor)
					throw new Error(
						"Set $EDITOR (or $VISUAL) to edit, or use: telos config set <file.json>",
					);
				const stored = await host.records.getConfig(application);
				const current = (upgradeConfigDocument(
					stored ?? EMPTY,
					declared(root),
				) ?? EMPTY) as ConfigDocument;
				const path = join(
					mkdtempSync(join(tmpdir(), "telos-config-")),
					`${application}.json`,
				);
				writeFileSync(path, `${JSON.stringify(current, null, "\t")}\n`);
				const result = spawnSync(editor, [path], {
					stdio: "inherit",
					shell: true,
				});
				if (result.status !== 0)
					throw new Error(`${editor} exited with ${result.status}`);
				const edited = readFileSync(path, "utf8");
				if (edited === `${JSON.stringify(current, null, "\t")}\n`) {
					console.log("unchanged");
					return;
				}
				const document = await check(root, JSON.parse(edited));
				await saveConfig(host, application, document, stored);
				forgetConfig(root);
				console.log(`saved config for ${application} on ${host.describe()}`);
				return;
			}
			default:
				throw new Error(USAGE);
		}
	},
};
