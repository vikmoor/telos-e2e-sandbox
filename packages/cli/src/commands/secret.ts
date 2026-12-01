import * as clack from "@clack/prompts";
import { generate } from "@telos/compiler";
import { loadHost, SHARED_SECRETS } from "@telos/control-plane";
import { PROJECT_SECRETS_STAGE } from "telos/platform";
import { parseArgs } from "../args.ts";
import { consoleReader, printConsole, projectPath } from "../console-client.ts";
import type { Command } from "../index.ts";

async function readStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks)
		.toString("utf8")
		.replace(/\r?\n$/u, "");
}

/** The value to store: typed at a hidden prompt when a terminal is attached, otherwise read from stdin so scripts can pipe it. */
async function readValue(name: string): Promise<string> {
	if (!process.stdin.isTTY) return readStdin();
	const answer = await clack.password({
		message: `Value for ${name}`,
		validate: (input) => (input ? undefined : "Required"),
	});
	if (clack.isCancel(answer)) {
		clack.cancel("Nothing stored.");
		process.exit(1);
	}
	return String(answer);
}

const usage =
	"Usage: telos secret <list | set <Name> | unset <Name>> [--env <name> | --project | --shared] [--workspace <slug> for hosted listing]";

export const secret: Command = {
	name: "secret",
	summary: "List and edit local secrets or list hosted secret names",
	help: usage,
	async run({ root, args }) {
		const { flags, positionals } = parseArgs(args);
		const [subcommand, name] = positionals;
		// --shared: host-level connections every project on the host reads when a stage has no value of its own.
		const shared = flags.shared === "true";
		// --project: values every environment of this project reads when it has none of its own.
		const projectWide =
			flags.project === "true" ||
			(flags.project !== undefined && flags.stage === undefined);
		const hosted =
			flags.workspace !== undefined ||
			(flags.project !== undefined && flags.project !== "true") ||
			(flags.stage !== undefined && flags.stage !== "local");
		if (hosted) {
			if (subcommand !== "list")
				throw new Error("Manage hosted secrets in Telos Console.");
			if (
				!shared &&
				!projectWide &&
				(!flags.stage || flags.stage === "local" || flags.stage === "true")
			)
				throw new Error(
					"Specify a hosted environment with --env, or use --project or --shared.",
				);
			const client = consoleReader(flags.workspace);
			const project = shared
				? ""
				: projectPath(
						root,
						flags.project === "true" ? undefined : flags.project,
					);
			const path = shared
				? "/secrets"
				: projectWide
					? `${project}/secrets`
					: `${project}/environments/${encodeURIComponent(flags.stage ?? "")}/secrets`;
			printConsole(await client.get(path));
			return;
		}
		const stage = shared
			? SHARED_SECRETS.stage
			: projectWide
				? PROJECT_SECRETS_STAGE
				: (flags.stage ?? "local");
		const { manifest } = generate(root);
		const project = shared ? SHARED_SECRETS.project : manifest.app.name;
		const declared = shared ? [] : manifest.secrets.map((entry) => entry.name);
		const host = await loadHost(root, shared ? undefined : stage);
		const where = shared
			? "the host's shared connections"
			: projectWide
				? "every environment of this project"
				: `stage ${stage}`;
		if (host.name !== "local" && subcommand !== "list")
			throw new Error(
				"Hosted secrets and providers are managed in Telos Console.",
			);
		switch (subcommand) {
			case "list": {
				const stored = new Set(await host.secrets.list(project, stage));
				const names = [...new Set([...declared, ...stored])].sort();
				if (names.length === 0) {
					console.log(`no secrets for ${where} on ${host.describe()}`);
					return;
				}
				console.log(`${where} on ${host.describe()}`);
				for (const entry of names) {
					const kind = declared.includes(entry) ? "" : "  (provider-level)";
					console.log(
						`  ${entry.padEnd(24)} ${stored.has(entry) ? "set" : "unset"}${kind}`,
					);
				}
				return;
			}
			case "set": {
				if (!name)
					throw new Error("Usage: telos secret set <Name> [--env <name>]");
				if (!shared && !declared.includes(name)) {
					console.warn(
						`note: "${name}" is not declared by the app; storing it as a provider-level secret`,
					);
				}
				const value = await readValue(name);
				if (value === "") throw new Error("Refusing to store an empty value.");
				await host.secrets.set(project, stage, name, value);
				console.log(`${name}: set for ${where} on ${host.describe()}`);
				return;
			}
			case "unset": {
				if (!name)
					throw new Error("Usage: telos secret unset <Name> [--env <name>]");
				await host.secrets.unset(project, stage, name);
				console.log(`${name}: unset for ${where}`);
				return;
			}
			default:
				throw new Error(usage);
		}
	},
};
