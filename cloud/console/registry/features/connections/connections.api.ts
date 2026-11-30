import { api, fail, type Outcome, ok } from "telos/api";
import { clock } from "telos/clock";
import {
	CONNECTION_NAME,
	type ConnectionView,
	connectionId,
	isApiKeyProvider,
	isProviderId,
	type NewConnection,
	PROVIDERS,
	type ProviderId,
	parseConnectionId,
	viewConnection,
	writableConnection,
} from "telos/platform";
import { authorize } from "~registry/access/authorize.ts";
import { PROVIDER_CATALOG, providerCopy } from "~registry/domain/providers.ts";
import { integrations } from "~registry/ports/integrations/integrations.port.ts";
import { connectionRemovalProblems } from "../projects/ownership.ts";
import { connections } from "./store.ts";

/** Every connection the workspace holds, without credential material, and the providers one may add. */
export const listWorkspaceConnections = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/connections",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async () => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const records = await connections.list();
		return ok({
			connections: records.map(viewConnection),
			providers: PROVIDER_CATALOG,
		});
	},
);

/** A connection as one environment sees it: the workspace's, since connections belong to the workspace. */
export type ScopedConnection = ConnectionView & {
	readonly source: "workspace";
};

/** The connections an environment can deploy with: every one the workspace holds. Environments hold none of their own. */
export const listEnvironmentConnections = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects/:project/environments/:environment/connections",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async (_input: {
		readonly project: string;
		readonly environment: string;
	}) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const scoped: ScopedConnection[] = (await connections.list()).map(
			(record) => ({ ...viewConnection(record), source: "workspace" }),
		);
		return ok({ connections: scoped });
	},
);

/** Verify an API key with its service and keep it as a connection of the workspace. */
export const connect = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/connections",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			unknownProvider: 404,
			invalidName: 422,
			exists: 409,
			rejected: 422,
			emptyValue: 422,
		},
	},
	async (input: {
		readonly provider: string;
		/** For a second account of the same provider: a lowercase name environments pick, such as "work". Omit for the default. */
		readonly name?: string;
		readonly label?: string;
		readonly value: string;
		/** Rejected legacy parameters: connections belong to the workspace, and a request naming either is refused. */
		readonly project?: string;
		readonly environment?: string;
		/** Replace the credential of an existing connection. */
		readonly replace?: boolean;
	}) => {
		const auth = await authorize("admin");
		if (!auth.ok) return auth;
		if (!isProviderId(input.provider))
			return fail("unknownProvider", `No provider "${input.provider}"`);
		const provider = input.provider;
		const definition = PROVIDERS[provider];
		if (!isApiKeyProvider(provider))
			return fail(
				"unknownProvider",
				`${definition.label} is connected through its own setup, not an API key`,
			);
		const name = input.name?.trim() || undefined;
		if (name !== undefined && !CONNECTION_NAME.test(name))
			return fail(
				"invalidName",
				`Connection name "${name}" must be lowercase, such as "work"`,
			);
		const scope = await scopeOf(input);
		if (!scope.ok) return scope;
		const value = input.value.trim();
		if (value === "")
			return fail("emptyValue", "Refusing to store an empty value");
		const id = connectionId(provider, name);
		const existing = await connections.get(id);
		if (existing && !input.replace)
			return fail(
				"exists",
				`${definition.label}${name ? ` "${name}"` : ""} is already connected; replace its credential instead`,
			);
		const verified = await integrations.verify(
			providerCopy(provider).verify,
			value,
		);
		if (!verified.ok) return fail("rejected", `Rejected: ${verified.detail}`);
		const label = input.label?.trim() || existing?.label;
		const connection: NewConnection = {
			id,
			provider,
			...(name ? { name } : {}),
			...(label ? { label } : {}),
			status: "verified",
			createdAt: existing?.createdAt ?? clock.iso(),
			verifiedAt: clock.iso(),
			credential: { type: "api-key", value },
		};
		await connections.put(connection);
		return ok({
			connection: viewConnection(connection),
			detail: verified.detail,
		});
	},
);

/** Change a connection's label without touching its credential. */
export const labelConnection = api(
	{
		mode: "command",
		expose: true,
		method: "PATCH",
		path: "/connections/:id",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			notFound: 404,
			invalidName: 422,
			unusable: 422,
		},
	},
	async (input: {
		readonly id: string;
		readonly label: string;
		/** Rejected legacy parameters: a request naming either is refused. */
		readonly project?: string;
		readonly environment?: string;
	}) => {
		const auth = await authorize("admin");
		if (!auth.ok) return auth;
		const scope = await scopeOf(input);
		if (!scope.ok) return scope;
		const record = await connections.get(input.id);
		if (!record) return fail("notFound", `No connection ${input.id}`);
		if (record.status === "invalid")
			return fail(
				"unusable",
				`Connection ${input.id} cannot be used: ${record.problem} Remove it and connect again.`,
			);
		const writable = writableConnection(record);
		if (!writable)
			return fail(
				"unusable",
				`Connection ${input.id} is marked ${record.status} without a complete credential, so it cannot be used. Connect it again.`,
			);
		const { label: _old, ...rest } = writable;
		const label = input.label.trim();
		const next: NewConnection = { ...rest, ...(label ? { label } : {}) };
		await connections.put(next);
		return ok({ connection: viewConnection(next) });
	},
);

/**
 * Remove a connection. Refused while anything depends on it
 * (`connectionRemovalProblems`), an unusable record included: the answer
 * lists what. For AWS the role and its stack stay in the other account,
 * since the console has no business deleting there on its own; the answer
 * says where they are. For GitHub the App stays installed.
 */
export const disconnect = api(
	{
		mode: "command",
		expose: true,
		method: "DELETE",
		path: "/connections/:id",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			notFound: 404,
			invalidName: 422,
			inUse: 409,
		},
	},
	async (input: {
		readonly id: string;
		/** Rejected legacy parameters: a request naming either is refused. */
		readonly project?: string;
		readonly environment?: string;
	}) => {
		const auth = await authorize("admin");
		if (!auth.ok) return auth;
		const scope = await scopeOf(input);
		if (!scope.ok) return scope;
		const record = await connections.get(input.id);
		if (!record) return fail("notFound", `No connection ${input.id}`);
		const problems = await connectionRemovalProblems(input.id);
		if (problems.length > 0)
			return fail(
				"inUse",
				`${input.id} is still in use, so it can be replaced but not removed: ${problems.join(" ")}`,
				problems,
			);
		await connections.remove(input.id);
		return ok({
			removed: input.id,
			...(record.credential.type === "assume-role"
				? {
						aws: {
							stackName: `telos-link-${record.name ?? ""}`,
							region: record.credential.region,
							accountId: record.credential.accountId ?? null,
						},
					}
				: {}),
		});
	},
);

/** The zones a Cloudflare connection's token can see, for picking one as an environment's DNS zone. */
export const cloudflareZones = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/connections/:id/zones",
		errors: { unauthorized: 401, forbidden: 403, notFound: 404, rejected: 422 },
	},
	async (input: {
		readonly id: string;
		/** Rejected legacy parameters: a request naming either is refused. */
		readonly project?: string;
		readonly environment?: string;
	}) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const parsed = parseConnectionId(input.id);
		const scope = await scopeOf(input);
		if (!scope.ok) return fail("notFound", `No connection ${input.id}`);
		const record = await connections.get(input.id);
		if (
			!parsed ||
			parsed.provider !== "cloudflare" ||
			!record ||
			record.credential.type !== "api-key"
		)
			return fail(
				"notFound",
				`Cloudflare connection ${input.id} is not connected`,
			);
		try {
			return ok({
				zones: await integrations.cloudflareZones(record.credential.value),
			});
		} catch (error) {
			return fail(
				"rejected",
				`Cloudflare rejected the stored token: ${(error as Error).message}`,
			);
		}
	},
);

/**
 * Connections belong to the workspace: a request that names a project or
 * environment (legacy parameters, from when an environment could hold its
 * own) is refused rather than kept for the workspace.
 */
async function scopeOf(input: {
	readonly project?: string;
	readonly environment?: string;
}): Promise<Outcome<undefined, "invalidName">> {
	if (input.project || input.environment)
		return fail(
			"invalidName",
			"Connections belong to the workspace. Select one in environment settings.",
		);
	return ok(undefined);
}

export type { ProviderId };
