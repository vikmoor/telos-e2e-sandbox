import { generate } from "@telos/compiler";
import {
	confirmResourceOwner,
	destroyResource,
	forgetResource,
	materializeProvider,
	provisionResource,
	readStageSecret,
	stageTarget,
} from "@telos/control-plane";
import {
	connectionOptionProblems,
	consoleJobTakeOver,
	type Host,
	instanceStage,
	isResourceKind,
	KNOWN_PROVIDERS,
	newClaim,
	type Provider,
	type ProviderSpec,
	placementOf,
	previewInstanceProblem,
	RESOURCE_KINDS,
	type ResourceKind,
	type ResourceRecord,
	readPlacement,
	type Target,
	type TelosConfig,
	targetLabel,
	targetStage,
} from "telos/platform";
import { parseArgs } from "../args.ts";
import { consoleReader, printConsole, projectPath } from "../console-client.ts";
import { runnerHost, runnerResourceJob } from "../console-runner.ts";
import type { Command } from "../index.ts";

const USAGE =
	"Usage: telos resource list --env <name> [--project <name>] [--workspace <slug>]";
const CONSOLE_ONLY = "Create or remove hosted resources in Telos Console.";
/**
 * What `--env` names, resolved once with everything the workspace knows:
 * the environments its config document declares and its preview records.
 * A resource job runs from Telos's own source, with no application config.
 */
async function targetOf(
	host: Host,
	project: string,
	name: string,
): Promise<Target> {
	const noCode: TelosConfig = { environments: {} };
	return stageTarget(noCode, host, project, name);
}

/**
 * Whose instance `--env` names for this work. In a console resource job,
 * the owner the console resolved when the job was requested
 * (`ConsoleResourceJob`), checked against the records
 * (`confirmResourceOwner`) and never classified again; refused, before
 * any work, when the job is for other work or the records say the stage is
 * someone else's.
 */
export async function workTarget(
	host: Host,
	project: string,
	stage: string,
	work: {
		readonly action: "create" | "destroy";
		readonly kind: ResourceKind;
		readonly name: string;
	},
): Promise<Target> {
	const job = runnerResourceJob();
	if (!job)
		throw new Error(
			"This console job names no instance and owner to work on: it is not a resource job's.",
		);
	if (
		job.action !== work.action ||
		job.project !== project ||
		job.kind !== work.kind ||
		job.name !== work.name
	)
		throw new Error(
			`This console resource job is to ${job.action} ${job.kind} ${job.name} in project ${job.project}, not to ${work.action} ${work.kind} ${work.name} in project ${project}.`,
		);
	return confirmResourceOwner(host, project, stage, {
		kind: work.kind,
		name: work.name,
		owner: job.owner,
	});
}

function describe(instance: ResourceRecord): string {
	const placement = readPlacement(instance.provider);
	const where = [
		placement?.provider ?? "?",
		placement?.region,
		placement?.connection ? `via ${placement.connection}` : undefined,
	]
		.filter(Boolean)
		.join(" ");
	const notes = [
		instance.forkOf
			? `fork of ${targetStage(instance.forkOf.owner)}`
			: undefined,
		instance.status === "failed"
			? `${instance.during === "destroy" ? "removing it failed" : "creating it failed"}: ${instance.error}`
			: undefined,
	]
		.filter(Boolean)
		.join("; ");
	return `  ${instanceStage(instance).padEnd(14)} ${instance.kind} ${instance.name.padEnd(16)} ${instance.status.padEnd(12)} ${where}${notes ? `  (${notes})` : ""}`;
}

function specFrom(
	kind: ResourceKind,
	flags: Readonly<Record<string, string>>,
): ProviderSpec {
	const name = flags.on;
	if (!name) throw new Error(USAGE);
	const allowed = KNOWN_PROVIDERS[name];
	if (!allowed)
		throw new Error(
			`Unknown provider "${name}". Known: ${Object.keys(KNOWN_PROVIDERS).join(", ")}.`,
		);
	if (!allowed.includes(kind))
		throw new Error(`Provider "${name}" cannot provision a ${kind}.`);
	const options: Record<string, unknown> = {
		...(flags.region ? { region: flags.region } : {}),
		...(flags.connection || name === "upstash"
			? { connection: flags.connection ?? "upstash" }
			: {}),
	};
	const problems = connectionOptionProblems(name, options, `--on ${name}`);
	if (problems.length > 0) throw new Error(problems.join("\n"));
	return { [name]: options };
}

async function providerOf(
	root: string,
	host: Host,
	spec: ProviderSpec,
	where: string,
): Promise<Provider> {
	return (await materializeProvider(spec, { root, host, where })) as Provider;
}

/**
 * A project's resources: infrastructure it owns apart from any commit.
 * Creating one provisions it in the provider account an environment names;
 * the application then binds to it by name on deploy.
 */
export const resource: Command = {
	name: "resource",
	summary: "Inspect hosted resources in a Console environment",
	help: USAGE,
	async run({ root, args }) {
		const { flags, positionals } = parseArgs(args);
		const [subcommand, kind, name] = positionals;
		if (subcommand === "list") {
			const environment = flags.stage;
			if (positionals.length !== 1 || !environment || environment === "true")
				throw new Error(USAGE);
			const client = consoleReader(flags.workspace);
			printConsole(
				await client.get(
					`${projectPath(root, flags.project)}/environments/${encodeURIComponent(environment)}/instances`,
				),
			);
			return;
		}
		if (subcommand !== "create" && subcommand !== "destroy")
			throw new Error(USAGE);

		const host =
			process.env.TELOS_JOB_TOKEN && process.env.TELOS_API_URL
				? runnerHost()
				: undefined;
		const job = process.env.TELOS_JOB;
		if (!host || !job) throw new Error(CONSOLE_ONLY);
		const project = flags.project ?? generate(root).manifest.app.name;
		const log = (message: string) => console.log(`  ${message}`);
		const claiming = () => ({
			claim: newClaim("job", job),
			takeOver: consoleJobTakeOver(host, project),
		});
		switch (subcommand) {
			case "create": {
				const environment = flags.stage;
				if (!kind || !name || !environment) throw new Error(USAGE);
				if (!isResourceKind(kind))
					throw new Error(
						`"${kind}" is not a resource kind. Kinds: ${RESOURCE_KINDS.join(", ")}.`,
					);
				// A preview's own instance is recorded as the preview's, so it goes with it.
				const target = await workTarget(host, project, environment, {
					action: "create",
					kind,
					name,
				});
				const existing = await host.records.getResource(
					project,
					environment,
					kind,
					name,
				);
				// A fork is made from an environment's instance; the name is classified like any other.
				if (flags.fork && kind !== "database")
					throw new Error("--fork applies to database resources.");
				const forkOwner = flags.fork
					? await targetOf(host, project, flags.fork)
					: undefined;
				if (forkOwner && forkOwner.kind !== "environment")
					throw new Error(
						`--fork names ${targetLabel(forkOwner)}; only an environment's instance can be forked.`,
					);
				const base = forkOwner
					? await host.records.getResource(
							project,
							targetStage(forkOwner),
							kind,
							name,
						)
					: undefined;
				// A preview's own instance agrees with what its deploy recorded for it.
				if (target.kind === "preview") {
					const record = (await host.records.getPreview(
						project,
						target.name,
					)) ?? {
						name: target.name,
						environment: target.environment,
						resources: [],
					};
					const problem = previewInstanceProblem(
						record,
						kind,
						name,
						forkOwner?.name,
					);
					if (problem) throw new Error(problem);
				}
				// Retrying, or forking, takes the provider already on record; a new resource names one.
				const spec = flags.on
					? specFrom(kind, flags)
					: (existing?.provider ?? base?.provider);
				if (!spec) throw new Error(USAGE);
				console.log(
					`${existing ? "provisioning" : "creating"} ${kind} ${name} in ${environment} on ${placementOf(spec).provider}`,
				);
				const instance = await provisionResource({
					root,
					host,
					project,
					target,
					kind,
					name,
					spec,
					provider: await providerOf(
						root,
						host,
						spec,
						`${kind} ${name} in ${environment}`,
					),
					readSecret: readStageSecret,
					...(forkOwner ? { forkOf: { kind, name, owner: forkOwner } } : {}),
					...claiming(),
					log,
				});
				console.log(`${kind} ${name} is ${instance.status} in ${environment}`);
				for (const [key, value] of Object.entries(instance.details ?? {}))
					console.log(`  ${key}  ${value}`);
				return;
			}
			case "destroy": {
				const environment = flags.stage;
				if (!kind || !name || !environment) throw new Error(USAGE);
				if (!isResourceKind(kind))
					throw new Error(
						`"${kind}" is not a resource kind. Kinds: ${RESOURCE_KINDS.join(", ")}.`,
					);
				const target = await workTarget(host, project, environment, {
					action: "destroy",
					kind,
					name,
				});
				const instance = await host.records.getResource(
					project,
					environment,
					kind,
					name,
				);
				if (!instance)
					throw new Error(`There is no ${kind} ${name} in ${environment}.`);
				console.log(describe(instance));
				// Telos never created an external database: its record and access go, the database stays.
				if (instance.source !== "telos") {
					await forgetResource({
						host,
						project,
						target,
						kind,
						name,
						log,
					});
					console.log(`deleted ${kind} ${name} from ${environment}`);
					return;
				}
				await destroyResource({
					root,
					host,
					project,
					target,
					kind,
					name,
					provider: await providerOf(
						root,
						host,
						instance.provider,
						`${kind} ${name} in ${environment}`,
					),
					readSecret: readStageSecret,
					...claiming(),
					log,
				});
				console.log(`deleted ${kind} ${name} from ${environment}`);
				return;
			}
			default:
				throw new Error(USAGE);
		}
	},
};
