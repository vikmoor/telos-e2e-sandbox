import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import * as clack from "@clack/prompts";
import { buildCatalog, generate } from "@telos/compiler";
import {
	assignProviders,
	forgetConfig,
	loadConfig,
	loadConfigFile,
	loadHost,
	localHost,
	requiredSecrets,
	stageConfig,
	stageShape,
} from "@telos/control-plane";
import {
	type ComponentNames,
	type ConfigDocument,
	type EnvironmentSpec,
	updateProject,
	upgradeConfigDocument,
} from "telos/platform";
import { parseArgs } from "../args.ts";
import { doctor, renderDoctor } from "../doctor.ts";
import { gitRoot, originRepository } from "../git.ts";
import type { Command } from "../index.ts";
import { firstStrategy, installTool, toolsFor } from "../tools.ts";

type Answers = {
	readonly host: "local" | "aws";
	readonly region?: string;
	readonly profile?: string;
	readonly stage: string;
	readonly provider: "local" | "aws";
	/** Databases named with --database Name=Secret. Setup places no database; each is pointed at `telos resource create`. */
	readonly byo: Readonly<Record<string, string>>;
	readonly yes: boolean;
	/** Preview environments for pull requests, based on this stage. */
	readonly previews?: PreviewAnswers;
	/** Deploy the stage at the end of setup. */
	readonly deploy: boolean;
	/** A linked account (by name) the stage deploys into, instead of the host account. */
	readonly account?: string;
	/** Where the stage's databases are meant to live. Setup creates none; it only names this provider in the command it suggests. */
	readonly databases?: "rds" | "neon";
};

export type PreviewAnswers = {
	/** `https://{stage}.preview.example.com`, or undefined for the provider's default URLs. */
	readonly url?: string;
	readonly dns?: "route53" | "cloudflare";
	readonly cloudflareZoneId?: string;
};

const interactive = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

function bail(value: unknown): asserts value is string | boolean {
	if (clack.isCancel(value)) {
		clack.cancel("Setup cancelled.");
		process.exit(1);
	}
}

async function ask(flags: Readonly<Record<string, string>>): Promise<Answers> {
	if (
		(flags.host && flags.host !== "local") ||
		(flags.provider && flags.provider !== "local")
	)
		throw new Error(
			"Hosted environments are managed in Telos Console. Sign in with `telos login` or visit https://console.telos.dev to connect your workspace and create projects.",
		);
	if (interactive()) clack.intro("Set up local development");
	const stage =
		flags.stage ??
		(interactive()
			? await clack.text({
					message: "Local environment name",
					initialValue: "local",
					validate: (value) =>
						/^[a-z][a-z0-9-]*$/u.test(value)
							? undefined
							: "Use lowercase kebab-case",
				})
			: "local");
	bail(stage);
	if (!/^[a-z][a-z0-9-]*$/u.test(String(stage)))
		throw new Error("Environment name must use lowercase kebab-case");
	if (flags.database !== undefined)
		throw new Error(
			"--database is gone: setup places no database. Record an external database with: telos resource create database <Name> --env <name> --on external",
		);
	return {
		host: "local",
		provider: "local",
		stage: String(stage),
		byo: {},
		yes: flags.yes === "true" || !interactive(),
		deploy: flags.deploy === "true",
		...(flags.previews === "true" ? { previews: {} } : {}),
	};
}

/** Whether a parent package.json declares Bun workspaces, in which case telos packages resolve as workspace:*. */
function insideWorkspace(root: string): boolean {
	let current = dirname(root);
	for (;;) {
		const candidate = join(current, "package.json");
		if (existsSync(candidate)) {
			const manifest = JSON.parse(readFileSync(candidate, "utf8")) as {
				workspaces?: unknown;
			};
			if (manifest.workspaces) return true;
		}
		const parent = dirname(current);
		if (parent === current) return false;
		current = parent;
	}
}

/** Make sure the app depends on the provider package the config imports, installing it if not. */
export function ensureProviderDependency(
	root: string,
	provider: string,
): string | undefined {
	const name = `@telos/provider-${provider}`;
	const path = join(root, "package.json");
	if (!existsSync(path)) return undefined;
	const manifest = JSON.parse(readFileSync(path, "utf8")) as {
		dependencies?: Record<string, string>;
		devDependencies?: Record<string, string>;
	};
	if (manifest.dependencies?.[name] || manifest.devDependencies?.[name])
		return undefined;
	const spec = insideWorkspace(root) ? `${name}@workspace:*` : name;
	const install = spawnSync("bun", ["add", "-d", spec], {
		cwd: root,
		encoding: "utf8",
	});
	if (install.status !== 0) {
		return `could not install ${name} (${install.stderr.trim().split("\n").at(-1) ?? "unknown error"}); add it to the app's devDependencies`;
	}
	return `installed ${name}`;
}

/** Save environment settings in this checkout's local config document. */
export async function writeStageDocument(
	root: string,
	application: string,
	answers: Answers,
	names: ComponentNames,
): Promise<readonly string[]> {
	const notes: string[] = [];
	const existing = await loadConfigFile(root);
	if (existing && Object.keys(existing.environments).length > 0) {
		return [
			`telos.config.ts declares environments in code (${Object.keys(existing.environments).join(", ")}), which take precedence; add ${answers.stage} there, or remove them to use the local config document`,
		];
	}
	const target =
		existing?.host?.name === "local" ? existing.host : localHost(root);
	const stored = await target.records.getConfig(application);
	const current = upgradeConfigDocument(
		stored ?? {
			version: 5 as const,
			environments: {},
		},
		names,
	) as ConfigDocument;
	const provider: EnvironmentSpec["provider"] =
		answers.provider === "local"
			? { local: {} }
			: {
					aws: {
						region: answers.region as string,
						...(answers.profile ? { profile: answers.profile } : {}),
						...(answers.account ? { connection: answers.account } : {}),
					},
				};
	// No database is placed: each is a resource of its own, created apart from the document.
	const environment: EnvironmentSpec = {
		provider,
		...(answers.previews?.dns === "cloudflare"
			? {
					dns: {
						cloudflare: answers.previews.cloudflareZoneId
							? { zoneId: answers.previews.cloudflareZoneId }
							: {},
					},
				}
			: {}),
		...(answers.previews
			? {
					previews: {
						ttl: "7d",
						...(answers.previews.url ? { url: answers.previews.url } : {}),
					},
				}
			: {}),
	};
	const document: ConfigDocument = {
		version: 5,
		environments: { ...current.environments, [answers.stage]: environment },
		updatedAt: new Date().toISOString(),
	};
	if (
		!(await target.records.putConfigIfUnchanged(application, document, stored))
	)
		throw new Error(
			`The config document for ${application} changed while setup was writing it. Run setup again.`,
		);
	forgetConfig(root);
	notes.push(
		`environment ${answers.stage} saved in the workspace's config for ${application}${answers.previews ? ", with previews" : ""}`,
	);
	// This machine runs a whole stage and keeps its own databases; everywhere else each one is created as a resource.
	if (answers.provider !== "local") {
		const on =
			answers.databases === "neon"
				? "neon"
				: answers.databases === "rds"
					? "aws"
					: "<provider>";
		for (const database of names.databases)
			notes.push(
				`database ${database} is not created by setup; create it with: telos resource create database ${database} --env ${answers.stage} --on ${on}`,
			);
	}
	return notes;
}

/** Tell the workspace about this project and, when the origin is a GitHub repository, where its code lives, so the console can deploy it and route pull requests to it. */
async function registerProject(root: string, name: string): Promise<void> {
	const config = existsSync(join(root, "telos.config.ts"))
		? await loadConfigFile(root)
		: undefined;
	const host = config?.host;
	if (host?.name !== "local") return;
	const repository = originRepository(root);
	const top = gitRoot(root);
	const directory = top ? relative(top, root) || "." : undefined;
	await updateProject(host, name, (existing) => ({
		name,
		createdAt: existing?.createdAt ?? new Date().toISOString(),
		...(repository
			? { repository }
			: existing?.repository
				? { repository: existing.repository }
				: {}),
		...(repository && directory
			? { directory }
			: existing?.directory
				? { directory: existing.directory }
				: {}),
	}));
}

export const setup: Command = {
	name: "setup",
	summary: "Set up a local environment, its secrets, and run the doctor",
	async run({ root, args }) {
		const { flags } = parseArgs(args);
		const answers = await ask(flags);
		const legacy = await loadConfigFile(root);
		if (
			(legacy || answers.stage !== "local") &&
			(await loadHost(root)).name !== "local"
		)
			throw new Error(
				"This project already uses a workspace. Use the built-in local environment or manage hosted environments in Telos Console.",
			);
		const say = (message: string) =>
			interactive() ? clack.log.step(message) : console.log(message);

		say("host: this machine (.telos/)");

		// Stage
		const { manifest } = generate(root);
		const catalog = buildCatalog(root, manifest);
		if (answers.previews?.dns === "cloudflare") {
			const added = ensureProviderDependency(root, "cloudflare");
			if (added) say(added);
		}
		// The default environment needs a document only when customizing it.
		await registerProject(root, manifest.app.name);
		if (answers.stage !== "local" || answers.previews || legacy) {
			const installed = ensureProviderDependency(root, answers.provider);
			if (installed) say(installed);
			for (const note of await writeStageDocument(
				root,
				manifest.app.name,
				answers,
				{
					runtimes: catalog.layout.runtimes.map((runtime) => runtime.name),
					databases: catalog.databases.map((database) => database.name),
					webApps: catalog.webApps.map((app) => app.name),
				},
			))
				say(note);
		}

		// Tools
		for (const tool of await toolsFor([answers.provider])) {
			const status = await tool.detect();
			if (status.installed) {
				say(`${tool.name}: ${status.detail}`);
				continue;
			}
			if (!tool.required) {
				say(`${tool.name}: ${status.detail} (optional; ${tool.purpose})`);
				continue;
			}
			const strategy = firstStrategy(tool);
			const how = tool.install
				? "download it now"
				: strategy?.command
					? `run ${strategy.command.join(" ")}`
					: "see instructions";
			const go =
				answers.yes || !interactive()
					? true
					: await clack.confirm({
							message: `${tool.name} is needed (${status.detail}). ${how}?`,
						});
			bail(go);
			if (!go) continue;
			const result = await installTool(tool, say);
			say(
				result.ok
					? `${tool.name}: ${result.detail}`
					: `${tool.name}: ${result.detail}`,
			);
		}

		// Secrets
		const host = await loadHost(root, answers.stage);
		const shape = stageShape(catalog, answers.stage);
		const entry = stageConfig(
			await loadConfig(root, { stage: answers.stage }),
			answers.stage,
		);
		const assignments = assignProviders(entry, shape);
		const missing: string[] = [];
		const { dns } = entry;
		for (const name of requiredSecrets(shape, assignments, dns)) {
			if (
				(await host.secrets.get(shape.application, answers.stage, name)) ===
				undefined
			)
				missing.push(name);
		}
		if (missing.length > 0 && interactive()) {
			clack.log.info(
				`Stage "${answers.stage}" needs ${missing.length} secret(s)`,
			);
			for (const name of missing) {
				const value = await clack.password({
					message: name,
					validate: (input) => (input ? undefined : "Required"),
				});
				bail(value);
				await host.secrets.set(
					shape.application,
					answers.stage,
					name,
					String(value),
				);
			}
			say(`stored ${missing.length} secret(s) on ${host.describe()}`);
		} else if (missing.length > 0) {
			say(
				`missing secrets for stage ${answers.stage}: ${missing.join(", ")}; set each with: telos secret set --env ${answers.stage} <Name>`,
			);
		}

		// Doctor
		const report = await doctor(root, answers.stage);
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

		// Deploy: previews need their base stage deployed before the first pull request.
		let deployNow = answers.deploy;
		if (interactive() && !answers.yes) {
			const go = await clack.confirm({
				message: answers.previews
					? `Deploy "${answers.stage}" now? Previews copy it, so it has to exist first.`
					: `Deploy "${answers.stage}" now?`,
				initialValue: Boolean(answers.previews),
			});
			bail(go);
			deployNow = Boolean(go);
		}
		if (deployNow) {
			const { deploy } = await import("./deploy.ts");
			await deploy.run({ root, args: ["--stage", answers.stage] });
		}
		const next = answers.previews
			? `${deployNow ? "" : `telos deploy --stage ${answers.stage}, then `}open Telos Console for hosted PR previews`
			: deployNow
				? `telos deploy --stage ${answers.stage} again whenever the app changes`
				: `telos deploy --stage ${answers.stage}`;
		if (interactive()) clack.outro(`Ready. Next: ${next}`);
		else console.log(`ready: ${next}`);
	},
};
