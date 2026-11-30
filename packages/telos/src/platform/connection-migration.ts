import {
	type Connection,
	type ConnectionStatus,
	connectionId,
	connectionKey,
	type GitHubInstallation,
	isConnectionKey,
	legacyProviderSecret,
	listConnections,
	type NewConnection,
	WORKSPACE_CONNECTIONS,
	writeConnection,
} from "./connections.ts";
import type { Host } from "./host.ts";
import { isApiKeyProvider, type ProviderId } from "./providers.ts";

/**
 * How earlier consoles kept connections, and the one-time migration onto
 * connection records. Nothing else reads these shapes; they are exported
 * for the migration's tests only.
 */

/**
 * One environment of one project. Earlier consoles could keep a provider key
 * for one environment only; the connection migration still writes such keys
 * where they were, as a `LegacyConnection`. Nothing reads them: connections
 * belong to the workspace.
 */
export type ConnectionScope = {
	readonly project: string;
	readonly environment: string;
};

/**
 * A provider key an earlier console kept for one environment, as the
 * connection migration converts it: a connection record stored under that
 * environment rather than the workspace. Only the migration writes one.
 */
export type LegacyConnection = Connection & { readonly scope: ConnectionScope };

type LegacyRecord = {
	readonly id: string;
	readonly provider: string;
	readonly name?: string;
	readonly label?: string;
	readonly scope: { readonly app: string; readonly stage: string };
	readonly status: ConnectionStatus;
	readonly verifiedAt?: string;
	readonly credential: {
		readonly app: string;
		readonly stage: string;
		readonly type: "api-key" | "assume-role";
		readonly secret: string;
	};
};

type LegacyLink = {
	readonly name: string;
	readonly region: string;
	readonly roleName: string;
	readonly externalId: string;
	readonly createdAt: string;
	readonly accountId?: string;
	readonly roleArn?: string;
	readonly verifiedAt?: string;
	readonly lastError?: string;
};

type LegacyGitHubApp = {
	readonly id: number;
	readonly slug: string;
	readonly htmlUrl: string;
	readonly clientId: string;
	readonly owner: string;
	readonly createdAt: string;
};

/**
 * Bring a workspace written by earlier consoles onto connection records,
 * once: linked AWS accounts, API keys kept as bare shared secrets with
 * their labels in an index, the metadata records that pointed at them, and
 * the GitHub App's pieces. Each legacy entry is removed as it is converted,
 * so a second run finds nothing to do. Returns what it converted.
 */
export async function migrateConnections(
	host: Host,
	now: () => string = () => new Date().toISOString(),
): Promise<readonly string[]> {
	const converted: string[] = [];
	const CONSOLE = WORKSPACE_CONNECTIONS.project;
	const existing = new Map(
		(await listConnections(host)).map((connection) => [
			connection.id,
			connection,
		]),
	);
	const save = async (connection: NewConnection | LegacyConnection) => {
		if ("scope" in connection) {
			// A key kept for one environment stays with it, as a record nothing reads.
			await host.secrets.set(
				connection.scope.project,
				connection.scope.environment,
				connectionKey(connection.id),
				JSON.stringify(connection),
			);
		} else {
			await writeConnection(host, connection);
			existing.set(connection.id, connection);
		}
		converted.push(connection.id);
	};

	// Linked AWS accounts.
	for (const name of await host.secrets.list(CONSOLE, "accounts")) {
		const raw = await host.secrets.get(CONSOLE, "accounts", name);
		if (raw) {
			const link = JSON.parse(raw) as LegacyLink;
			const previous = existing.get(connectionId("aws", name));
			const fields = {
				id: connectionId("aws", name),
				provider: "aws",
				name,
				...(previous?.label ? { label: previous.label } : {}),
				createdAt: link.createdAt,
				...(link.verifiedAt ? { verifiedAt: link.verifiedAt } : {}),
			} as const;
			const credential = {
				type: "assume-role",
				region: link.region,
				roleName: link.roleName,
				externalId: link.externalId,
				...(link.accountId ? { accountId: link.accountId } : {}),
			} as const;
			const { roleArn } = link;
			// Verified only with the role it was verified against; a link marked verified
			// without one (a contradiction no connection is written with) is failed, saying so.
			const lastError =
				link.lastError ??
				(link.verifiedAt
					? "It was marked verified but names no role to assume. Link it again."
					: undefined);
			await save(
				link.verifiedAt && roleArn
					? {
							...fields,
							status: "verified",
							...(link.lastError ? { lastError: link.lastError } : {}),
							credential: { ...credential, roleArn },
						}
					: {
							...fields,
							status: lastError ? "failed" : "pending",
							...(lastError ? { lastError } : {}),
							credential: { ...credential, ...(roleArn ? { roleArn } : {}) },
						},
			);
		}
		await host.secrets.unset(CONSOLE, "accounts", name);
	}

	// Metadata records that pointed at credentials kept elsewhere.
	const pointers: LegacyRecord[] = [];
	for (const name of await host.secrets.list(CONSOLE, "provider-connections")) {
		const raw = await host.secrets.get(CONSOLE, "provider-connections", name);
		if (raw) pointers.push(JSON.parse(raw) as LegacyRecord);
		await host.secrets.unset(CONSOLE, "provider-connections", name);
	}

	// Bare API keys, on the shared stage and anywhere a pointer named.
	const places = new Map<string, LegacyRecord[]>();
	places.set(`${CONSOLE}/${WORKSPACE_CONNECTIONS.stage}`, []);
	for (const pointer of pointers) {
		if (pointer.credential.type !== "api-key") continue;
		const key = `${pointer.credential.app}/${pointer.credential.stage}`;
		places.set(key, [...(places.get(key) ?? []), pointer]);
	}
	for (const [place, pointed] of places) {
		const [project, stage] = place.split("/") as [string, string];
		const shared = project === CONSOLE && stage === WORKSPACE_CONNECTIONS.stage;
		const indexRaw = await host.secrets.get(project, stage, "ConnectionsIndex");
		const labels = indexRaw
			? (JSON.parse(indexRaw) as Record<string, string>)
			: {};
		const scope: ConnectionScope | undefined = shared
			? undefined
			: { project, environment: stage };
		for (const secret of await host.secrets.list(project, stage)) {
			if (isConnectionKey(secret) || secret === "ConnectionsIndex") continue;
			const pointer = pointed.find((p) => p.credential.secret === secret);
			const legacy = pointer
				? {
						provider: pointer.provider as ProviderId,
						...(pointer.name ? { name: pointer.name } : {}),
					}
				: shared
					? legacyProviderSecret(secret)
					: undefined;
			// Only a provider that authenticates with an API key was ever kept as a bare key.
			if (!legacy || !isApiKeyProvider(legacy.provider)) continue;
			const value = await host.secrets.get(project, stage, secret);
			if (value === undefined) continue;
			const label = pointer?.label ?? labels[secret];
			const connection: NewConnection = {
				id: connectionId(legacy.provider, legacy.name),
				provider: legacy.provider,
				...(legacy.name ? { name: legacy.name } : {}),
				...(label ? { label } : {}),
				status: pointer?.status ?? "connected",
				createdAt: pointer?.verifiedAt ?? now(),
				...(pointer?.verifiedAt ? { verifiedAt: pointer.verifiedAt } : {}),
				credential: { type: "api-key", value },
			};
			await save(scope ? { ...connection, scope } : connection);
			await host.secrets.unset(project, stage, secret);
			delete labels[secret];
		}
		if (indexRaw) {
			if (Object.keys(labels).length === 0)
				await host.secrets.unset(project, stage, "ConnectionsIndex");
			else
				await host.secrets.set(
					project,
					stage,
					"ConnectionsIndex",
					JSON.stringify(labels),
				);
		}
	}

	// The GitHub App, kept as several secrets on its own stage.
	const githubNames = await host.secrets.list(CONSOLE, "github");
	if (githubNames.length > 0) {
		const read = (name: string) => host.secrets.get(CONSOLE, "github", name);
		const appRaw = await read("App");
		const app = appRaw ? (JSON.parse(appRaw) as LegacyGitHubApp) : undefined;
		const pem = await read("PrivateKey");
		const webhookSecret = await read("WebhookSecret");
		const clientSecret = await read("ClientSecret");
		const installationRaw = await read("Installation");
		const installation = installationRaw
			? (JSON.parse(installationRaw) as GitHubInstallation)
			: undefined;
		const setupState = await read("ManifestState");
		if (app && pem && webhookSecret && clientSecret) {
			await save({
				id: "github",
				provider: "github",
				status: installation ? "verified" : "connected",
				createdAt: app.createdAt,
				...(installation ? { verifiedAt: installation.at } : {}),
				credential: {
					type: "github-app",
					app: {
						id: app.id,
						slug: app.slug,
						htmlUrl: app.htmlUrl,
						clientId: app.clientId,
						owner: app.owner,
						pem,
						webhookSecret,
						clientSecret,
					},
					...(installation ? { installation } : {}),
				},
			});
		} else if (setupState) {
			await save({
				id: "github",
				provider: "github",
				status: "pending",
				createdAt: now(),
				credential: { type: "github-app", setupState },
			});
		}
		for (const name of githubNames)
			await host.secrets.unset(CONSOLE, "github", name);
	}
	return converted;
}
