import { CONSOLE_RECORDS_PROJECT, CONSOLE_STORES } from "./console.ts";
import type { Host } from "./host.ts";
import { isProviderId, PROVIDERS, type ProviderId } from "./providers.ts";
import { KEBAB_CASE } from "./targets.ts";

/**
 * A connection is a credential the workspace holds for a provider: an API
 * key, a role another AWS account lets the workspace assume, or the GitHub
 * App the console registered. One record per connection, credential
 * included, sealed like every other secret. Environments pick one by its
 * id; the control plane reads the credential at deploy time.
 */

export type ConnectionStatus = "pending" | "connected" | "verified" | "failed";

export type ApiKeyCredential = {
	readonly type: "api-key";
	readonly value: string;
	readonly email?: string;
};

/** A role in another AWS account, created there by the console's one-click stack. */
export type AssumeRoleCredential = {
	readonly type: "assume-role";
	readonly region: string;
	readonly roleName: string;
	readonly externalId: string;
	readonly accountId?: string;
	readonly roleArn?: string;
};

export type GitHubInstallation = {
	readonly id: number;
	readonly account: string;
	readonly at: string;
};

/** The GitHub App the console registered through the manifest flow, and where it is installed. */
export type GitHubAppCredential = {
	readonly type: "github-app";
	/** Echoed back by GitHub so the manifest callback is ours. Set before the App exists. */
	readonly setupState?: string;
	readonly app?: {
		readonly id: number;
		readonly slug: string;
		readonly htmlUrl: string;
		readonly clientId: string;
		readonly owner: string;
		readonly pem: string;
		readonly webhookSecret: string;
		readonly clientSecret: string;
	};
	readonly installation?: GitHubInstallation;
};

export type Credential =
	| ApiKeyCredential
	| AssumeRoleCredential
	| GitHubAppCredential;

/** The credential a provider's connections hold, by how `PROVIDERS` says it authenticates. */
export type CredentialOf<P extends ProviderId> = Extract<
	Credential,
	{ readonly type: (typeof PROVIDERS)[P]["authentication"] }
>;

type ConnectionFields = {
	/** `neon` for a provider's default connection, `neon:work` for a named one. What config refers to. */
	readonly id: string;
	readonly name?: string;
	readonly label?: string;
	readonly createdAt: string;
	readonly verifiedAt?: string;
	readonly lastError?: string;
};

/** A connection to one provider: it holds the kind of credential that provider authenticates with. */
export type ConnectionOf<P extends ProviderId> = ConnectionFields & {
	readonly provider: P;
	readonly status: ConnectionStatus;
	readonly credential: CredentialOf<P>;
};

/** A workspace connection, as read. The provider decides the credential: an AWS connection holds a role, Neon an API key. */
export type Connection = { [P in ProviderId]: ConnectionOf<P> }[ProviderId];

/**
 * A provider's credential complete enough to be used: an AWS role with the
 * role it was verified against (`roleArn`), the GitHub App registered, or
 * an API key (always whole).
 */
export type CompleteCredentialOf<P extends ProviderId> = P extends "aws"
	? AssumeRoleCredential & { readonly roleArn: string }
	: P extends "github"
		? GitHubAppCredential & {
				readonly app: NonNullable<GitHubAppCredential["app"]>;
			}
		: CredentialOf<P>;

/**
 * A connection to one provider as it is written: a verified or connected
 * one holds its complete credential (`CompleteCredentialOf`); one pending
 * or failed may not yet. So a verified AWS connection with no role, or a
 * connected GitHub one with no App, cannot be written; only reading an old
 * record finds one (`decodeConnection` reads the first as invalid, and
 * `usableConnection` uses neither). The stored shape is `Connection`'s.
 */
export type NewConnectionOf<P extends ProviderId> = ConnectionFields & {
	readonly provider: P;
} & (
		| {
				readonly status: "verified" | "connected";
				readonly credential: CompleteCredentialOf<P>;
		  }
		| {
				readonly status: "pending" | "failed";
				readonly credential: CredentialOf<P>;
		  }
	);

/** A workspace connection as `writeConnection` takes it (`NewConnectionOf`). */
export type NewConnection = {
	[P in ProviderId]: NewConnectionOf<P>;
}[ProviderId];

/**
 * A stored record that is not a connection Telos can use: unreadable, an
 * unknown provider, a credential of the wrong kind for its provider, or a
 * verified AWS connection that names no role. Read as it is so it can be
 * listed (with `problem`) and removed; never written, never deployed with.
 */
export type InvalidConnection = Omit<ConnectionFields, "createdAt"> & {
	/** The provider the record names, as stored; it may not be one Telos knows. */
	readonly provider: string;
	readonly status: "invalid";
	readonly createdAt?: string;
	/** What is wrong with the record, in words. */
	readonly problem: string;
	readonly credential: { readonly type: "invalid" };
};

/** A connection record as read: a connection, or one that cannot be used and says why. */
export type ReadConnection = Connection | InvalidConnection;

/**
 * A connection that deploys and resource work can use: verified, or for an
 * API key or the GitHub App connected, for AWS with the role it was
 * verified against, and for GitHub with the App registered (its
 * installation may still be to come: a webhook names one). Obtained only
 * through `usableConnection`; whoever holds one need not check its
 * credential again.
 */
export type UsableConnection =
	| (ConnectionOf<"aws"> & {
			readonly status: "verified";
			readonly credential: AssumeRoleCredential & { readonly roleArn: string };
	  })
	| (ConnectionOf<"github"> & {
			readonly status: "verified" | "connected";
			readonly credential: GitHubAppCredential & {
				readonly app: NonNullable<GitHubAppCredential["app"]>;
			};
	  })
	| (Exclude<Connection, { readonly provider: "aws" | "github" }> & {
			readonly status: "verified" | "connected";
	  });

/** The connection a deploy can use, or undefined: missing, invalid, not yet verified or connected, an AWS link with no role, or a GitHub connection with no App. */
export function usableConnection(
	connection: ReadConnection | undefined,
): UsableConnection | undefined {
	if (!connection || connection.status === "invalid") return undefined;
	if (connection.provider === "aws")
		return connection.status === "verified" && connection.credential.roleArn
			? (connection as UsableConnection)
			: undefined;
	if (connection.provider === "github" && !connection.credential.app)
		return undefined;
	return connection.status === "verified" || connection.status === "connected"
		? (connection as UsableConnection)
		: undefined;
}

const STATUSES: readonly string[] = [
	"pending",
	"connected",
	"verified",
	"failed",
] satisfies readonly ConnectionStatus[];

const text = (value: unknown): value is string => typeof value === "string";

/** What is wrong with a credential for a provider that authenticates as `authentication`, or undefined when nothing is. */
function credentialProblem(
	provider: ProviderId,
	credential: Readonly<Record<string, unknown>>,
	status: string,
): string | undefined {
	const authentication = PROVIDERS[provider].authentication;
	if (credential.type !== authentication)
		return `${PROVIDERS[provider].label} connections hold ${authentication === "assume-role" ? "a linked role" : authentication === "api-key" ? "an API key" : "a GitHub App"}, but this one holds ${text(credential.type) ? `"${credential.type}"` : "no credential"}.`;
	if (credential.type === "api-key" && !text(credential.value))
		return "Its API key is missing.";
	if (
		provider === "upstash" &&
		(!text(credential.email) || !/^[^\s@:]+@[^\s@:]+$/u.test(credential.email))
	)
		return "Its Upstash account email is missing or invalid.";
	if (
		credential.type === "assume-role" &&
		!(
			text(credential.region) &&
			text(credential.roleName) &&
			text(credential.externalId)
		)
	)
		return "Its linked role is missing its region, role name, or external id.";
	if (
		credential.type === "assume-role" &&
		status === "verified" &&
		!text(credential.roleArn)
	)
		return "It is marked verified but names no role to assume.";
	return undefined;
}

/**
 * A stored connection record, read. A record whose provider, credential,
 * and status fit together reads as stored; any other reads as an
 * `InvalidConnection` saying what is wrong, so it is listed and can be
 * removed but is never used. The stored JSON is not changed.
 */
export function decodeConnection(raw: string, id: string): ReadConnection {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		parsed = undefined;
	}
	const record =
		parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Readonly<Record<string, unknown>>)
			: undefined;
	const invalid = (problem: string): InvalidConnection => ({
		id: text(record?.id) ? record.id : id,
		provider: text(record?.provider) ? record.provider : "unknown",
		...(text(record?.name) ? { name: record.name } : {}),
		...(text(record?.label) ? { label: record.label } : {}),
		...(text(record?.createdAt) ? { createdAt: record.createdAt } : {}),
		status: "invalid",
		problem,
		credential: { type: "invalid" },
	});
	if (!record) return invalid("The record cannot be read.");
	const { provider, status, credential } = record;
	if (!text(provider) || !isProviderId(provider))
		return invalid(
			`"${String(provider)}" is not a provider Telos connects to.`,
		);
	if (!text(status) || !STATUSES.includes(status))
		return invalid(`"${String(status)}" is not a connection status.`);
	if (!text(record.id) || !text(record.createdAt))
		return invalid("The record has no id or creation time.");
	if (!credential || typeof credential !== "object")
		return invalid("The record holds no credential.");
	const problem = credentialProblem(
		provider,
		credential as Readonly<Record<string, unknown>>,
		status,
	);
	return problem ? invalid(problem) : (record as Connection);
}

/** A connection as anything outside the workspace may see it: no credential material. An invalid record says what is wrong (`problem`). */
export type ConnectionView = ConnectionFields & {
	/** A provider Telos connects to; an invalid record's may be any name it stored. */
	readonly provider: string;
	readonly status: ReadConnection["status"];
	readonly credential: { readonly type: Credential["type"] | "invalid" };
	readonly problem?: string;
	readonly aws?: Omit<AssumeRoleCredential, "type" | "externalId">;
	readonly github?: {
		readonly app?: Pick<
			NonNullable<GitHubAppCredential["app"]>,
			"id" | "slug" | "htmlUrl" | "owner"
		>;
		readonly installation?: GitHubInstallation;
	};
};

export function viewConnection(connection: ReadConnection): ConnectionView {
	if (connection.status === "invalid")
		return { ...connection, createdAt: connection.createdAt ?? "" };
	const { credential, ...rest } = connection;
	const view: ConnectionView = {
		...rest,
		credential: { type: credential.type },
	};
	if (credential.type === "assume-role") {
		const { type: _type, externalId: _hidden, ...aws } = credential;
		return { ...view, aws };
	}
	if (credential.type === "github-app") {
		return {
			...view,
			github: {
				...(credential.app
					? {
							app: {
								id: credential.app.id,
								slug: credential.app.slug,
								htmlUrl: credential.app.htmlUrl,
								owner: credential.app.owner,
							},
						}
					: {}),
				...(credential.installation
					? { installation: credential.installation }
					: {}),
			},
		};
	}
	return view;
}

/** Where workspace connections and shared custom secrets live: a stage of the console's own project. */
export const WORKSPACE_CONNECTIONS = {
	project: CONSOLE_RECORDS_PROJECT,
	stage: CONSOLE_STORES.connections.stage,
} as const;

/** Connection names: lowercase kebab-case, as stage names are. */
export const CONNECTION_NAME = KEBAB_CASE;
/** A reference as config writes it: `neon`, `neon:work`, `aws:production`. */
export const CONNECTION_REFERENCE = /^[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)?$/u;

/** The secret name a connection record is stored under; the prefix keeps records apart from ordinary secrets. */
const KEY_PREFIX = "connection:";

export function connectionId(provider: ProviderId, name?: string): string {
	return name ? `${provider}:${name}` : provider;
}

export function parseConnectionId(
	id: string,
): { readonly provider: ProviderId; readonly name?: string } | undefined {
	if (!CONNECTION_REFERENCE.test(id)) return undefined;
	const [provider, name] = id.split(":");
	if (!provider || !isProviderId(provider)) return undefined;
	return name ? { provider, name } : { provider };
}

/** A reference as an environment wrote it, resolved against the provider it sits under: `work` under neon is `neon:work`. */
export function qualifyConnection(
	provider: ProviderId,
	reference: string,
): string {
	return reference.includes(":") || reference === provider
		? reference
		: connectionId(provider, reference);
}

/** The secret name of a connection's record. */
export function connectionKey(id: string): string {
	return `${KEY_PREFIX}${id}`;
}

export function isConnectionKey(name: string): boolean {
	return name.startsWith(KEY_PREFIX);
}

/** One connection record, read through `decodeConnection`. */
export async function readConnection(
	host: Host,
	id: string,
): Promise<ReadConnection | undefined> {
	const raw = await host.secrets.get(
		WORKSPACE_CONNECTIONS.project,
		WORKSPACE_CONNECTIONS.stage,
		connectionKey(id),
	);
	return raw ? decodeConnection(raw, id) : undefined;
}

/**
 * A connection read, as it may be written again (relabelled, say): itself
 * when its status and credential agree, undefined when it is verified or
 * connected with an incomplete credential (`NewConnectionOf`), which no
 * write repeats.
 */
export function writableConnection(
	connection: Connection,
): NewConnection | undefined {
	if (connection.status === "pending" || connection.status === "failed")
		return connection as NewConnection;
	const { credential } = connection;
	if (credential.type === "assume-role" && !credential.roleArn)
		return undefined;
	if (credential.type === "github-app" && !credential.app) return undefined;
	// Checked just above: a verified or connected one holds its complete credential.
	return connection as NewConnection;
}

/** Write a connection's record: one whose status and credential agree (`NewConnection`). */
export async function writeConnection(
	host: Host,
	connection: NewConnection,
): Promise<void> {
	await host.secrets.set(
		WORKSPACE_CONNECTIONS.project,
		WORKSPACE_CONNECTIONS.stage,
		connectionKey(connection.id),
		JSON.stringify(connection),
	);
}

export async function deleteConnection(host: Host, id: string): Promise<void> {
	await host.secrets.unset(
		WORKSPACE_CONNECTIONS.project,
		WORKSPACE_CONNECTIONS.stage,
		connectionKey(id),
	);
}

/** Every connection record of the workspace, by id, invalid ones included. */
export async function listConnections(
	host: Host,
): Promise<readonly ReadConnection[]> {
	const { project, stage } = WORKSPACE_CONNECTIONS;
	const names = await host.secrets.list(project, stage);
	const connections: ReadConnection[] = [];
	for (const name of names) {
		if (!isConnectionKey(name)) continue;
		const raw = await host.secrets.get(project, stage, name);
		if (raw)
			connections.push(decodeConnection(raw, name.slice(KEY_PREFIX.length)));
	}
	return connections.sort((a, b) => a.id.localeCompare(b.id));
}

/** The workspace connection a reference names. Undefined when nothing matches or the provider differs. */
export async function findConnection(
	host: Host,
	provider: ProviderId,
	reference: string,
): Promise<ReadConnection | undefined> {
	const found = await readConnection(
		host,
		qualifyConnection(provider, reference),
	);
	return found && found.provider === provider ? found : undefined;
}

/** The provider and name a stage secret named before connections had records: `NeonApiKeyWork` was neon's `work`. */
export function legacyProviderSecret(
	secret: string,
): { readonly provider: ProviderId; readonly name?: string } | undefined {
	for (const [provider, definition] of Object.entries(PROVIDERS)) {
		if (!("legacySecret" in definition)) continue;
		if (secret === definition.legacySecret)
			return { provider: provider as ProviderId };
		const suffix = secret.slice(definition.legacySecret.length);
		if (
			secret.startsWith(definition.legacySecret) &&
			/^[A-Z][A-Za-z0-9]*$/u.test(suffix)
		)
			return {
				provider: provider as ProviderId,
				name: suffix.replace(/([a-z0-9])([A-Z])/gu, "$1-$2").toLowerCase(),
			};
	}
	return undefined;
}

/** "work" to "Work", "us-east" to "UsEast". */
export function pascalCase(name: string): string {
	return name
		.split(/[^A-Za-z0-9]+/u)
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join("");
}
