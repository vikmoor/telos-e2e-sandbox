import { findApplicationRoot } from "@telos/compiler";
import { build } from "./commands/build.ts";
import { catalog } from "./commands/catalog.ts";
import { check } from "./commands/check.ts";
import { config } from "./commands/config.ts";
import { connection } from "./commands/connection.ts";
import { db } from "./commands/db.ts";
import { deploy } from "./commands/deploy.ts";
import { destroy } from "./commands/destroy.ts";
import { dev } from "./commands/dev.ts";
import { doctor } from "./commands/doctor.ts";
import { gen } from "./commands/gen.ts";
import { host } from "./commands/host.ts";
import { invoke } from "./commands/invoke.ts";
import { jobs } from "./commands/jobs.ts";
import {
	loginCommand,
	logoutCommand,
	whoamiCommand,
} from "./commands/login.ts";
import { model } from "./commands/model.ts";
import { preview } from "./commands/preview.ts";
import { provider } from "./commands/provider.ts";
import { resource } from "./commands/resource.ts";
import { sandbox } from "./commands/sandbox.ts";
import { secret } from "./commands/secret.ts";
import { serve } from "./commands/serve.ts";
import { setup } from "./commands/setup.ts";
import { test } from "./commands/test.ts";
import { tools } from "./commands/tools.ts";
import { prepareConsoleRunner } from "./console-runner.ts";

export type CommandContext = {
	readonly root: string;
	readonly args: readonly string[];
};

export type Command = {
	readonly name: string;
	readonly summary: string;
	/** Earlier names still accepted, kept out of the usage listing. */
	readonly aliases?: readonly string[];
	readonly run: (context: CommandContext) => Promise<void>;
};

const commands: readonly Command[] = [
	setup,
	invoke,
	jobs,
	loginCommand,
	logoutCommand,
	whoamiCommand,
	dev,
	gen,
	check,
	model,
	sandbox,
	test,
	build,
	deploy,
	serve,
	destroy,
	preview,
	db,
	secret,
	connection,
	resource,
	host,
	config,
	provider,
	tools,
	doctor,
	catalog,
];

const NO_APP_ROOT_COMMANDS = new Set(["login", "logout", "whoami"]);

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
	const command = commands.find(
		(candidate) => candidate.name === name || candidate.aliases?.includes(name),
	);
	if (!command) {
		console.error(`Unknown command "${name}".\n\n${usage()}`);
		process.exitCode = 1;
		return;
	}
	try {
		if (NO_APP_ROOT_COMMANDS.has(command.name)) {
			await command.run({ root: process.cwd(), args });
			return;
		}
		const root = findApplicationRoot(process.cwd());
		await prepareConsoleRunner(root, { name: command.name });
		await command.run({ root, args });
	} catch (error) {
		console.error(
			`telos ${name}: ${error instanceof Error ? error.message : String(error)}`,
		);
		process.exitCode = 1;
	}
}
