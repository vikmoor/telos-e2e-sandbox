import * as clack from "@clack/prompts";
import { generate } from "@telos/compiler";
import {
	confirmResourceOwner,
	destroyResource,
	forgetResource,
	loadHost,
	materializeProvider,
	provisionResource,
	readStageSecret,
	stageTarget,
} from "@telos/control-plane";
import {
	adoptExternalResource,
	cliTakeOver,
	connectionOptionProblems,
	consoleJobTakeOver,
	consoleWorkProblem,
	databaseUrlProblem,
	EXTERNAL_PROVIDER,
	externalDatabaseRef,
	type Host,
	instanceStage,
	instancesOf,
	isResourceKind,
	KNOWN_PROVIDERS,
	newClaim,
	type Provider,
	type ProviderSpec,
	placementOf,
	previewInstanceProblem,
	type ResourceKind,
	type ResourceRecord,
	readPlacement,
	type Target,
	type TelosConfig,
	targetLabel,
	targetStage,
} from "telos/platform";
import { parseArgs } from "../args.ts";
import { runnerHost, runnerResourceJob } from "../console-runner.ts";
import type { Command } from "../index.ts";
import { readValue } from "./secret.ts";

const USAGE = [
	"Usage: telos resource list [--env <name>] [--json]",
	"       telos resource create database <Name> --env <name> --on <provider> [--region <r>] [--connection <id>] [--fork <environment>] [--take-over]",
	"       telos resource create database <Name> --env <name> --on external   (an external database, one you already run; prompts for its URL, or reads stdin)",
	"       telos resource destroy database <Name> --env <name> [--yes] [--take-over]",
	"  --take-over takes over a create or delete left in flight by work that has stopped.",
	"  --project <name> names the project when there is no application here.",
].join("\n");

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
 * someone else's. By hand, what `targetOf` resolves the name to.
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
	if (!job) {
		if (runnerHost())
			throw new Error(
				"This console job names no instance and owner to work on: it is not a resource job's.",
			);
		return targetOf(host, project, stage);
	}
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

/** Connect once, so a wrong URL is found now rather than by the next deploy's migrations. */
async function checkConnection(url: string): Promise<void> {
	const { openDeployedDatabase } = await import("telos/internal/deployed");
	try {
		const connection = await Promise.race([
			openDeployedDatabase(url),
			new Promise<never>((_resolve, reject) =>
				setTimeout(() => reject(new Error("timed out after 10s")), 10_000),
			),
		]);
		await connection.migrations.query("select 1");
	} catch (error) {
		throw new Error(
			`Could not connect to the database: ${(error as Error).message}. Pass --no-check to record it anyway.`,
		);
	}
}

function specFrom(flags: Readonly<Record<string, string>>): ProviderSpec {
	const name = flags.on;
	if (!name) throw new Error(USAGE);
	const allowed = KNOWN_PROVIDERS[name];
	if (!allowed)
		throw new Error(
			`Unknown provider "${name}". Known: ${Object.keys(KNOWN_PROVIDERS).join(", ")}.`,
		);
	const options: Record<string, unknown> = {
		...(flags.region ? { region: flags.region } : {}),
		...(flags.connection ? { connection: flags.connection } : {}),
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
	summary:
		"A project's resources, kept apart from its code: list | create database <Name> --env <name> --on <provider> | destroy database <Name> --env <name>",
	async run({ root, args }) {
		const { flags, positionals } = parseArgs(args);
		const [subcommand, kind, name] = positionals;
		const project = flags.project ?? generate(root).manifest.app.name;
		// A console job names its workspace itself; otherwise it is the application's.
		const runner = runnerHost();
		const host = runner ?? (await loadHost(root));
		/**
		 * Outside a console job, the CLI has no queue: it refuses to create,
		 * record, delete, or forget an instance while the console's queues
		 * show work on the same instance or a deploy of the project running.
		 * That is a check, not the console's admission (see
		 * `consoleWorkProblem`).
		 */
		const outOfConsoleWay = async (ref: {
			readonly kind: "database";
			readonly name: string;
			readonly owner: Target;
		}) => {
			if (runner) return;
			const problem = await consoleWorkProblem(host, project, ref);
			if (problem) throw new Error(problem);
		};
		const log = (message: string) => console.log(`  ${message}`);
		/**
		 * Who this operation is (see `OperationClaim`): a console job by its
		 * id, so a job run again resumes its own work, and may take over what
		 * the console's queues show has stopped; by hand, a fresh claim that
		 * takes over nothing unless told to (`--take-over`).
		 */
		const job = runner ? process.env.TELOS_JOB : undefined;
		const claiming = () =>
			job
				? {
						claim: newClaim("job", job),
						takeOver: consoleJobTakeOver(host, project),
					}
				: {
						claim: newClaim("cli"),
						takeOver: cliTakeOver(flags["take-over"] === "true"),
					};
		switch (subcommand) {
			case "list": {
				const all = await host.records.listResources(project);
				const shown = flags.stage
					? instancesOf(all, await targetOf(host, project, flags.stage))
					: all;
				if (flags.json === "true") {
					console.log(JSON.stringify(shown, null, "\t"));
					return;
				}
				if (shown.length === 0) {
					console.log(
						`no resources for ${project}${flags.stage ? ` in ${flags.stage}` : ""} on ${host.describe()}`,
					);
					return;
				}
				console.log(`resources of ${project} on ${host.describe()}`);
				for (const instance of shown) console.log(describe(instance));
				return;
			}
			case "create": {
				const environment = flags.stage;
				if (!kind || !name || !environment) throw new Error(USAGE);
				if (!isResourceKind(kind))
					throw new Error(`"${kind}" is not a resource kind. Kinds: database.`);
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
				if (flags.on === EXTERNAL_PROVIDER) {
					// An external database: nothing is created, only its access (its connection URL) is kept. Only an environment holds one.
					const ref = externalDatabaseRef({ kind, name, owner: target });
					const url = (await readValue(`${name} connection URL`)).trim();
					const problem = databaseUrlProblem(url);
					if (problem) throw new Error(problem);
					if (flags["no-check"] !== "true") await checkConnection(url);
					await outOfConsoleWay(ref);
					const adopted = await adoptExternalResource(host, project, {
						...ref,
						access: { url },
					});
					console.log(
						`${kind} ${name} is ${adopted.status} in ${environment}: an external database on ${adopted.details?.host}`,
					);
					return;
				}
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
					? specFrom(flags)
					: (existing?.provider ?? base?.provider);
				if (!spec) throw new Error(USAGE);
				await outOfConsoleWay({ kind, name, owner: target });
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
					throw new Error(`"${kind}" is not a resource kind. Kinds: database.`);
				const instance = await host.records.getResource(
					project,
					environment,
					kind,
					name,
				);
				if (!instance)
					throw new Error(`There is no ${kind} ${name} in ${environment}.`);
				console.log(describe(instance));
				const target = await workTarget(host, project, environment, {
					action: "destroy",
					kind,
					name,
				});
				await outOfConsoleWay({ kind, name, owner: target });
				if (flags.yes !== "true") {
					if (!process.stdin.isTTY)
						throw new Error("Pass --yes to destroy without a prompt.");
					const go = await clack.confirm({
						message:
							instance.source === "telos"
								? `Delete ${kind} ${name} in ${environment}? All of its data will be lost.`
								: `Forget ${kind} ${name} in ${environment}? The database itself is left as it is.`,
						initialValue: false,
					});
					if (clack.isCancel(go) || !go) {
						console.log("kept");
						return;
					}
				}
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
