import { createHash } from "node:crypto";
import {
	type DeploymentReceipt,
	decodePreviewRecord,
	type Host,
	type ManagedInstance,
	type PreviewRecord,
	REQUIREMENTS_STAGE,
	WORKER_PROTOCOL,
} from "telos/platform";
import type { FixtureRecords } from "telos/platform/fixtures";
import type { TestApp } from "telos/testing";
import { WORKSPACE_HEADER } from "~registry/access/authorize.ts";
import type { WorkspaceRole } from "~registry/access/workspace-context.ts";
import type { Catalog } from "~registry/domain/catalog.ts";
import type { Execution } from "~registry/domain/execution.ts";
import { authPort } from "~registry/ports/auth/auth.port.ts";
import { currentDocument } from "../features/config/settings.ts";
import type { Source } from "../features/resources/requirements.ts";

export const SESSION_KEY = "test-session-key-at-least-32-characters-long";
export const IDENTITY = "dev@telos.test";

export type CallAuth =
	| "signed-in"
	| null
	| string
	| {
			readonly token?: string;
			readonly cookie?: string;
			readonly workspace?: string;
			readonly role?: WorkspaceRole;
	  };

/** Seed a real Better Auth user/workspace/session row in Postgres and return a bearer token. */
export async function testBearerToken(options?: {
	readonly userId?: string;
	readonly email?: string;
	readonly name?: string;
	readonly workspaceId?: string;
	readonly workspaceSlug?: string;
	readonly workspaceName?: string;
	readonly role?: WorkspaceRole;
}): Promise<string> {
	const seeded = await authPort.seedTestSession({
		userId: options?.userId ?? "test-user-default",
		email: options?.email ?? IDENTITY,
		name: options?.name ?? "Test Developer",
		workspaceId: options?.workspaceId ?? "default",
		workspaceSlug: options?.workspaceSlug ?? options?.workspaceId ?? "default",
		workspaceName: options?.workspaceName ?? "Test Workspace",
		role: options?.role ?? "owner",
	});
	return seeded.token;
}

/**
 * Send a request as a signed-in user (or anonymously with `auth: null`),
 * decoding the JSON body (or null for 204).
 */
export async function call<T = unknown>(
	app: TestApp,
	method: string,
	path: string,
	body?: unknown,
	auth: CallAuth = "signed-in",
): Promise<{ readonly status: number; readonly body: T }> {
	const headers: Record<string, string> = {};
	if (auth === "signed-in") {
		const token = await testBearerToken();
		headers.authorization = `Bearer ${token}`;
	} else if (typeof auth === "string") {
		if (auth.startsWith("Bearer ")) headers.authorization = auth;
		else headers.cookie = auth;
	} else if (auth && typeof auth === "object") {
		if (auth.token) headers.authorization = `Bearer ${auth.token}`;
		else if (auth.cookie) headers.cookie = auth.cookie;
		else {
			const token = await testBearerToken({
				...(auth.workspace ? { workspaceId: auth.workspace } : {}),
				...(auth.role ? { role: auth.role } : {}),
			});
			headers.authorization = `Bearer ${token}`;
		}
		if (auth.workspace) headers[WORKSPACE_HEADER] = auth.workspace;
	}
	const response = await app.request(path, {
		method,
		headers,
		...(body === undefined ? {} : { json: body }),
	});
	const decoded = response.status === 204 ? null : await response.json();
	return { status: response.status, body: decoded as T };
}

export function catalogOf(overrides: Partial<Catalog> = {}): Catalog {
	return {
		version: 1,
		application: "shop",
		fingerprint: "fp-1",
		modules: [
			{
				name: "shop",
				endpoints: [
					{
						name: "listOrders",
						address: "shop.listOrders",
						mode: "query",
						fingerprint: "e1",
						http: { method: "GET", path: "/orders" },
					},
				],
				databases: ["Shop"],
				ports: [],
				repositories: ["Orders"],
				readers: ["ListOrders"],
				secrets: [],
			},
		],
		databases: [
			{
				name: "Shop",
				module: "shop",
				migrations: ["0000_initial.sql"],
				fingerprint: "d1",
			},
		],
		ports: [],
		secrets: [],
		webApps: [],
		routes: [{ method: "GET", path: "/orders", address: "shop.listOrders" }],
		...overrides,
	};
}

/** The build a started record runs: a deploy run, resource job, or inspection. Throws when it has none. */
export function buildOf(record: Execution | undefined): string {
	if (!record || record.status === "queued" || !record.buildId)
		throw new Error(`No build started (${record?.status ?? "no record"})`);
	return record.buildId;
}

/** A project's saved settings in today's shape, as the console reads them. */
export async function savedConfig(host: Host, project: string) {
	return currentDocument(await host.records.getConfig(project));
}

/** A receipt as a deploy writes it: an environment's own, answered by its own `Shop`, unless `overrides` say otherwise. */
export function receiptOf(
	overrides: Partial<DeploymentReceipt> = {},
): DeploymentReceipt {
	const stage = overrides.stage ?? "dev";
	const target = overrides.target ?? { kind: "environment", name: stage };
	return {
		version: 1,
		application: "shop",
		stage,
		target,
		provider: "aws",
		deployedAt: "2026-09-01T10:00:00.000Z",
		catalogFingerprint: "fp-1",
		runtimes: [
			{
				name: "application",
				sha256: "abc",
				url: "https://api.example.test",
				provider: "aws",
			},
		],
		databases: [
			{
				name: "Shop",
				applied: ["0000_initial.sql"],
				provider: "neon",
				resource: "Shop",
				instance: { kind: "database", name: "Shop", owner: target },
				generation: "g1",
			},
		],
		webApps: [
			{ name: "Shop", url: "https://shop.example.test", provider: "aws" },
		],
		details: { region: "us-east-2" },
		providers: [
			{
				name: "neon",
				main: false,
				kinds: ["database"],
				requiredSecrets: ["NeonApiKey"],
			},
			{
				name: "aws",
				main: true,
				kinds: ["runtime", "webApp"],
				requiredSecrets: [],
			},
		],
		...overrides,
	};
}

export function previewOf(
	overrides: Partial<PreviewRecord> = {},
): PreviewRecord {
	return decodePreviewRecord({
		name: "pr-5",
		environment: "dev",
		origin: "pr",
		number: 5,
		createdAt: "2026-09-01T10:00:00.000Z",
		deployedAt: "2026-09-01T10:00:00.000Z",
		expiresAt: "2026-12-01T00:00:00.000Z",
		resources: [],
		...overrides,
	});
}

/** Seed read requirements for tests about deployment rather than compilation. */
export async function seedInspection(
	host: Host,
	source: Source,
	catalog = catalogOf(),
) {
	const id = createHash("sha256").update(JSON.stringify(source)).digest("hex");
	await host.secrets.set(
		"telos-console",
		"inspections",
		id,
		JSON.stringify({
			id,
			attempt: "seeded",
			source,
			status: "succeeded",
			createdAt: "2026-01-01T00:00:00.000Z",
			finishedAt: "2026-01-01T00:00:00.000Z",
		}),
	);
	await host.secrets.set(
		source.project,
		REQUIREMENTS_STAGE,
		id,
		JSON.stringify({
			sha: source.sha,
			catalog: {
				...catalog,
				layout: {
					kind: "monolith",
					runtimes: [{ name: "application", modules: [] }],
				},
			},
			protocol: WORKER_PROTOCOL,
		}),
	);
	await host.records.putCatalog(source.project, catalog.fingerprint, catalog);
}

/** Record a ready database resource in an environment, as a finished provision would have, for tests that deploy an application declaring it. */
export async function readyDatabase(
	host: Host & { readonly records: FixtureRecords },
	project: string,
	environment: string,
	name: string,
	/** Other fields, such as another state or owner. */
	overrides: Readonly<Record<string, unknown>> = {},
): Promise<ManagedInstance> {
	const instance = {
		kind: "database",
		name,
		owner: { kind: "environment", name: environment },
		provider: { neon: { region: "aws-us-east-2" } },
		status: "ready",
		generation: "g1",
		source: "telos",
		createdAt: "2026-09-01T09:00:00.000Z",
		updatedAt: "2026-09-01T09:00:00.000Z",
		...overrides,
	} as ManagedInstance;
	await host.records.putResource(project, instance);
	return instance;
}
