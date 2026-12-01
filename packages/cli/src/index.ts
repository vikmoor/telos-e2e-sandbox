import { type ApplicationManifest, findApplicationRoot } from "@telos/compiler";
import { parseArgs } from "./args.ts";
import { agent } from "./commands/agent.ts";
import { build } from "./commands/build.ts";
import { catalog } from "./commands/catalog.ts";
import { check } from "./commands/check.ts";
import { config } from "./commands/config.ts";
import { connection } from "./commands/connection.ts";
import { db } from "./commands/db.ts";
import { deploy } from "./commands/deploy.ts";
import { destroy } from "./commands/destroy.ts";
import { dev } from "./commands/dev.ts";
import { diff } from "./commands/diff.ts";
import { doctor } from "./commands/doctor.ts";
import { events } from "./commands/events.ts";
import { gen } from "./commands/gen.ts";
import { invoke } from "./commands/invoke.ts";
import { jobs } from "./commands/jobs.ts";
import {
	loginCommand,
	logoutCommand,
	whoamiCommand,
} from "./commands/login.ts";
import { mail } from "./commands/mail.ts";
import { make } from "./commands/make.ts";
import { model } from "./commands/model.ts";
import { newApp } from "./commands/new.ts";
import { provider } from "./commands/provider.ts";
import { resource } from "./commands/resource.ts";
import { sandbox } from "./commands/sandbox.ts";
import { schedules } from "./commands/schedules.ts";
import { secret } from "./commands/secret.ts";
import { serve } from "./commands/serve.ts";
import { setup } from "./commands/setup.ts";
import { stressCommand } from "./commands/stress.ts";
import { audit, traces } from "./commands/telemetry.ts";
import { test } from "./commands/test.ts";
import { tools } from "./commands/tools.ts";
import { workspace } from "./commands/workspace.ts";
import { prepareConsoleRunner } from "./console-runner.ts";

export type CommandContext = {
	readonly root: string;
	readonly args: readonly string[];
	readonly generated?: ApplicationManifest;
};

export type Command = {
	readonly name: string;
	readonly summary: string;
	/** Static help can be printed before resolving an application. */
	readonly help?: string;
	readonly run: (context: CommandContext) => Promise<void>;
};

const commands: readonly Command[] = [
	setup,
	invoke,
	audit,
	traces,
	jobs,
	schedules,
	mail,
	events,
	loginCommand,
	logoutCommand,
	whoamiCommand,
	agent,
	dev,
	gen,
	newApp,
	make,
	check,
	diff,
	model,
	sandbox,
	stressCommand,
	test,
	build,
	deploy,
	serve,
	destroy,
	db,
	secret,
	connection,
	resource,
	workspace,
	config,
	provider,
	tools,
	doctor,
	catalog,
];

const NO_APP_ROOT_COMMANDS = new Set([
	"login",
	"logout",
	"whoami",
	"new",
	"agent",
	"workspace",
	"connection",
]);

function hostedReadWithoutCheckout(
	name: string,
	args: readonly string[],
): boolean {
	if (!["config", "provider", "resource", "secret"].includes(name))
		return false;
	const {
		flags,
		positionals: [action],
	} = parseArgs(args);
	const explicitProject = Boolean(flags.project && flags.project !== "true");
	if (name === "config") return action === "show" && explicitProject;
	if (action !== "list") return false;
	if (name !== "secret") return explicitProject;
	const hosted =
		flags.workspace !== undefined ||
		explicitProject ||
		(flags.stage !== undefined && flags.stage !== "local");
	return hosted && (explicitProject || flags.shared === "true");
}

function usage(): string {
	const width = Math.max(...commands.map((command) => command.name.length));
	return [
		"Usage: telos <command> [options]",
		"",
		...commands.map(
			(command) => `  ${command.name.padEnd(width)}  ${command.summary}`,
		),
	].join("\n");
}

export async function main(argv: readonly string[]): Promise<void> {
	const [name, ...args] = argv;
	if (!name || name === "--help" || name === "-h" || name === "help") {
		console.log(usage());
		return;
	}
	const command = commands.find((candidate) => candidate.name === name);
	if (!command) {
		console.error(`Unknown command "${name}".\n\n${usage()}`);
		process.exitCode = 1;
		return;
	}
	if (
		command.help &&
		args.length === 1 &&
		(args[0] === "--help" || args[0] === "-h")
	) {
		console.log(command.help);
		return;
	}
	try {
		if (
			NO_APP_ROOT_COMMANDS.has(command.name) ||
			hostedReadWithoutCheckout(command.name, args)
		) {
			await command.run({ root: process.cwd(), args });
			return;
		}
		const root = findApplicationRoot(process.cwd());
		const generated = await prepareConsoleRunner(root, { name: command.name });
		await command.run({ root, args, ...(generated ? { generated } : {}) });
	} catch (error) {
		console.error(
			`telos ${name}: ${error instanceof Error ? error.message : String(error)}`,
		);
		process.exitCode = 1;
	}
}
