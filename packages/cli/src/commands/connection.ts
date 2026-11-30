import { generate } from "@telos/compiler";
import { loadHost } from "@telos/control-plane";
import { connectionRemovalProblems } from "@telos/control-plane/ownership";
import {
	connectionId,
	deleteConnection,
	isApiKeyProvider,
	isProviderId,
	listConnections,
	PROVIDERS,
	parseConnectionId,
	type ReadConnection,
	readConnection,
	writeConnection,
} from "telos/platform";
import { parseArgs } from "../args.ts";
import type { Command } from "../index.ts";
import { readValue } from "./secret.ts";

const USAGE =
	"Usage: telos connection <list | set <provider[:name]> [--label text] | unset <provider[:name]>>";

function describeConnection(connection: ReadConnection): string {
	const credential =
		connection.status === "invalid"
			? `unusable: ${connection.problem}`
			: connection.credential.type === "assume-role"
				? `AWS account ${connection.credential.accountId ?? "pending"}`
				: connection.credential.type === "github-app"
					? `GitHub App ${connection.credential.app?.slug ?? "pending"}`
					: "API key";
	return `  ${connection.id.padEnd(24)} ${connection.status.padEnd(10)} ${credential}${connection.label ? `  (${connection.label})` : ""}`;
}

/**
 * The workspace's connections: credentials every project may deploy with.
 * API keys can be set here; AWS accounts and GitHub are connected in the
 * console, which walks through the role and the App.
 */
export const connection: Command = {
	name: "connection",
	summary:
		"The workspace's connections to providers: list | set <provider[:name]> (prompts, or reads stdin) | unset <provider[:name]>",
	async run({ root, args }) {
		const { flags, positionals } = parseArgs(args);
		const [subcommand, reference] = positionals;
		const project = generate(root).manifest.app.name;
		const host = await loadHost(root);
		if (host.name !== "local" && subcommand !== "list")
			throw new Error(
				"Hosted secrets and providers are managed in Telos Console.",
			);
		switch (subcommand) {
			case "list": {
				const connections = await listConnections(host);
				if (connections.length === 0) {
					console.log(`no connections on ${host.describe()}`);
					return;
				}
				console.log(`connections on ${host.describe()}`);
				for (const entry of connections) console.log(describeConnection(entry));
				return;
			}
			case "set": {
				const parsed = reference ? parseConnectionId(reference) : undefined;
				if (!parsed) throw new Error(USAGE);
				const { provider } = parsed;
				if (!isApiKeyProvider(provider))
					throw new Error(
						`${PROVIDERS[provider].label} is connected in the console under Workspace, Connections, not with an API key.`,
					);
				const id = connectionId(provider, parsed.name);
				const value = await readValue(id);
				if (value === "") throw new Error("Refusing to store an empty value.");
				const existing = await readConnection(host, id);
				const now = new Date().toISOString();
				const label = flags.label ?? existing?.label;
				await writeConnection(host, {
					id,
					provider,
					...(parsed.name ? { name: parsed.name } : {}),
					...(label ? { label } : {}),
					status: "connected",
					createdAt: existing?.createdAt ?? now,
					credential: { type: "api-key", value },
				});
				console.log(`${id}: connected for the workspace on ${host.describe()}`);
				return;
			}
			case "unset": {
				const parsed = reference ? parseConnectionId(reference) : undefined;
				if (!parsed || !isProviderId(parsed.provider)) throw new Error(USAGE);
				const id = connectionId(parsed.provider, parsed.name);
				// Set it again to replace its key; removing it is refused while anything depends on it.
				const problems = await connectionRemovalProblems(host, id, {
					projects: [project],
				});
				if (problems.length > 0)
					throw new Error(
						`${id} is still in use, so it can be set again but not removed:\n- ${problems.join("\n- ")}`,
					);
				await deleteConnection(host, id);
				console.log(`${id}: removed from ${host.describe()}`);
				return;
			}
			default:
				throw new Error(USAGE);
		}
	},
};
