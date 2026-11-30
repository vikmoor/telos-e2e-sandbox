import { buildCatalog, generate } from "@telos/compiler";
import {
	assignProviders,
	findStageSecret,
	loadConfig,
	loadHost,
	previewContext,
	readStageSecret,
	resolveScope,
	type StageScope,
	sliceFor,
	stageProviders,
	stageShape,
} from "@telos/control-plane";
import type { HostCheck, ProviderSummary } from "telos/platform";
import { parseArgs } from "../args.ts";
import type { Command } from "../index.ts";
import { toolChecks } from "../tools.ts";
import { readValue } from "./secret.ts";

const USAGE =
	"Usage: telos provider <list [--env <name>] | check <name> --env <name> | secrets <name> --env <name> [--set]>";

function renderCheck(check: HostCheck): string {
	return `  ${check.ok ? "✓" : "✗"} ${check.name}: ${check.detail}`;
}

/** Which of a provider's required secrets the host has values for. */
async function secretStatus(
	root: string,
	scope: StageScope,
	project: string,
	stage: string,
	provider: ProviderSummary,
): Promise<
	readonly {
		readonly name: string;
		readonly set: boolean;
		readonly source?: string;
	}[]
> {
	const host = await loadHost(root, stage);
	const status: { name: string; set: boolean; source?: string }[] = [];
	for (const name of provider.requiredSecrets) {
		const found = await findStageSecret(host, project, scope.target, name);
		status.push({
			name,
			set: found !== undefined,
			...(found ? { source: found.source } : {}),
		});
	}
	return status;
}

function findProvider(
	providers: readonly ProviderSummary[],
	name: string,
	stage: string,
): ProviderSummary {
	const match = providers.find((provider) => provider.name === name);
	if (!match) {
		throw new Error(
			`Stage "${stage}" does not use a provider named "${name}". It uses: ${providers.map((provider) => provider.name).join(", ")}.`,
		);
	}
	return match;
}

export const provider: Command = {
	name: "provider",
	summary:
		"What each environment runs on: list [--env <name>] | check <name> --env <name> | secrets <name> --env <name> [--set]",
	async run({ root, args }) {
		const { flags, positionals } = parseArgs(args);
		const [subcommand, name] = positionals;
		if (flags.set === "true" && (await loadHost(root)).name !== "local")
			throw new Error(
				"Hosted provider credentials are managed in Telos Console.",
			);
		const { manifest } = generate(root);
		const catalog = buildCatalog(root, manifest);
		const loaded = await loadConfig(root, { stage: flags.stage });
		/** The stage resolved once: a preview reads its base's providers. */
		const scopeOf = async (stage: string) =>
			resolveScope(
				loaded,
				await loadHost(root, stage),
				catalog.application,
				stage,
			);
		const stagesOf = async (stage: string) =>
			stageProviders((await scopeOf(stage)).entry, stageShape(catalog, stage));
		switch (subcommand) {
			case "list": {
				const stages = flags.stage
					? [flags.stage]
					: Object.keys(loaded.environments);
				if (stages.length === 0) {
					console.log("no environments configured; run: telos setup");
					return;
				}
				for (const stage of stages) {
					console.log(`stage ${stage}`);
					for (const entry of await stagesOf(stage)) {
						const secrets = await secretStatus(
							root,
							await scopeOf(stage),
							catalog.application,
							stage,
							entry,
						);
						const needs = secrets.length
							? `  needs ${secrets.map((s) => `${s.name}${s.set ? (s.source && s.source !== "stage" ? ` (${s.source})` : "") : " (unset)"}`).join(", ")}`
							: "";
						console.log(
							`  ${entry.name.padEnd(10)} ${entry.kinds.join(", ").padEnd(26)}${entry.main ? " main" : "     "}${needs}`,
						);
					}
				}
				return;
			}
			case "check": {
				const stage = flags.stage;
				if (!name || !stage) throw new Error(USAGE);
				const entry = findProvider(await stagesOf(stage), name, stage);
				const host = await loadHost(root, stage);
				const shape = stageShape(catalog, stage);
				const checks: HostCheck[] = [...(await toolChecks([entry.name]))];
				for (const secret of await secretStatus(
					root,
					await scopeOf(stage),
					catalog.application,
					stage,
					entry,
				))
					checks.push({
						name: `secret ${secret.name}`,
						ok: secret.set,
						detail: secret.set
							? "set"
							: `unset; run: telos provider secrets ${entry.name} --env ${stage} --set`,
					});
				const scope = await scopeOf(stage);
				const live = scope.entry;
				const previews = await previewContext(
					loaded,
					host,
					catalog.application,
					scope,
				);
				const assignment = assignProviders(live, shape).find(
					(candidate) => candidate.provider.name === entry.name,
				);
				const implementation = assignment?.provider;
				if (assignment && implementation?.preflight) {
					checks.push(
						...(await implementation.preflight({
							shape: sliceFor(shape, assignment),
							...(previews ? { previews } : {}),
							secret: (secretName) =>
								readStageSecret(
									host,
									catalog.application,
									scope.target,
									secretName,
								),
						})),
					);
				}
				console.log(
					`provider ${entry.name} on stage ${stage} (${entry.kinds.join(", ")})`,
				);
				for (const check of checks) console.log(renderCheck(check));
				const ok = checks.every((check) => check.ok);
				console.log(ok ? "ready" : "not ready");
				if (!ok) process.exitCode = 1;
				return;
			}
			case "secrets": {
				const stage = flags.stage;
				if (!name || !stage) throw new Error(USAGE);
				const entry = findProvider(await stagesOf(stage), name, stage);
				const status = await secretStatus(
					root,
					await scopeOf(stage),
					catalog.application,
					stage,
					entry,
				);
				if (status.length === 0) {
					console.log(
						`provider ${entry.name} needs no secrets of its own on stage ${stage}`,
					);
					return;
				}
				const host = await loadHost(root, stage);
				console.log(
					`provider ${entry.name} on stage ${stage} (${host.describe()})`,
				);
				for (const secret of status) {
					if (secret.set || flags.set !== "true") {
						console.log(
							`  ${secret.name.padEnd(24)} ${secret.set ? "set" : "unset"}`,
						);
						continue;
					}
					const value = await readValue(secret.name);
					if (value === "")
						throw new Error("Refusing to store an empty value.");
					await host.secrets.set(
						catalog.application,
						stage,
						secret.name,
						value,
					);
					console.log(`  ${secret.name.padEnd(24)} set`);
				}
				if (flags.set !== "true" && status.some((secret) => !secret.set))
					console.log(
						`  set the missing ones with: telos provider secrets ${entry.name} --env ${stage} --set`,
					);
				return;
			}
			default:
				throw new Error(USAGE);
		}
	},
};
