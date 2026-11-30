import { randomBytes, timingSafeEqual } from "node:crypto";
import { api, fail, ok } from "telos/api";
import { clock } from "telos/clock";
import {
	type ConnectionOf,
	connectionId,
	type NewConnectionOf,
	viewConnection,
} from "telos/platform";
import { authorize } from "~registry/access/authorize.ts";
import {
	currentWorkspaceId,
	withWorkspace,
} from "~registry/access/workspace-context.ts";
import { validName } from "~registry/domain/names.ts";
import { awsAccess } from "~registry/ports/aws/aws.port.ts";
import { controlStore } from "~registry/ports/control/control.port.ts";
import { connectionRemovalProblems } from "../projects/ownership.ts";
import { linkTemplate } from "./awsTemplate.ts";
import { connections } from "./store.ts";

/**
 * AWS connects through a role in the user's account, created there by a
 * one-click CloudFormation stack. The connection is pending until the role
 * can be assumed, which the stack announces by itself or a person confirms.
 */
const TEMPLATE_KEY = "console/cloudformation/telos-link.yaml";
const LINK_HOURS = 12;

type AwsConnection = ConnectionOf<"aws">;

async function readAws(name: string): Promise<AwsConnection | undefined> {
	const record = await connections.get(connectionId("aws", name));
	return record?.status !== "invalid" && record?.provider === "aws"
		? record
		: undefined;
}

/** Where the stack announces the account: a public endpoint on this console, authenticated by the external id. */
function callbackUrl(
	origin: string | undefined,
	name: string,
): string | undefined {
	if (!origin) return undefined;
	return `${origin.replace(/\/$/u, "")}/api/accounts/${encodeURIComponent(name)}/announce`;
}

/** Where the person clicks to create the role in the other account: CloudFormation's quick-create with every parameter filled in. */
async function quickCreateUrl(
	connection: AwsConnection,
	origin?: string,
	enableWorkspaceHost = false,
): Promise<string> {
	const me = await awsAccess.identity();
	const template = await awsAccess.publish(
		TEMPLATE_KEY,
		linkTemplate(),
		"text/yaml",
		LINK_HOURS * 3600,
	);
	const name = connection.name ?? "";
	const callback = callbackUrl(origin, name);
	const params = new URLSearchParams({
		templateURL: template,
		stackName: `telos-link-${name}`,
		param_TrustedAccountId: me.account,
		param_ExternalId: connection.credential.externalId,
		param_RoleName: connection.credential.roleName,
		...(enableWorkspaceHost ? { param_EnableWorkspaceHost: "true" } : {}),
		...(callback ? { param_CallbackUrl: callback } : {}),
	});
	return `https://${connection.credential.region}.console.aws.amazon.com/cloudformation/home?region=${connection.credential.region}#/stacks/quickcreate?${params.toString()}`;
}

/** Start connecting an AWS account: a pending connection plus the one-click link that creates the role there. */
export const connectAws = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/connections/aws",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			invalidName: 422,
			exists: 409,
		},
	},
	async (input: {
		readonly name: string;
		readonly region: string;
		readonly label?: string;
		readonly origin?: string;
		readonly enableWorkspaceHost?: boolean;
	}) => {
		const auth = await authorize("admin");
		if (!auth.ok) return auth;
		const name = validName(input.name);
		if (!name.ok) return name;
		if (await connections.get(connectionId("aws", name.value)))
			return fail(
				"exists",
				`An AWS connection named ${name.value} already exists`,
			);
		const externalId = randomBytes(24).toString("hex");
		const connection: NewConnectionOf<"aws"> = {
			id: connectionId("aws", name.value),
			provider: "aws",
			name: name.value,
			...(input.label?.trim() ? { label: input.label.trim() } : {}),
			status: "pending",
			createdAt: clock.iso(),
			credential: {
				type: "assume-role",
				region: input.region,
				roleName: `telos-link-${name.value}`,
				externalId,
			},
		};
		await connections.put(connection);
		await controlStore.registerAwsAnnouncement(
			externalId,
			currentWorkspaceId(),
			name.value,
		);
		return ok({
			connection: viewConnection(connection),
			quickCreateUrl: await quickCreateUrl(
				connection,
				input.origin,
				input.enableWorkspaceHost === true,
			),
		});
	},
);

/** A fresh quick-create link for a pending connection, since the signed template URL expires. */
export const awsLink = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/connections/:id/link",
		errors: { unauthorized: 401, forbidden: 403, notFound: 404 },
	},
	async (input: {
		readonly id: string;
		readonly origin?: string;
		readonly enableWorkspaceHost?: boolean;
	}) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const connection = await readAws(nameOf(input.id));
		if (!connection) return fail("notFound", `No AWS connection ${input.id}`);
		const me = await awsAccess.identity();
		return ok({
			quickCreateUrl: await quickCreateUrl(
				connection,
				input.origin,
				input.enableWorkspaceHost === true,
			),
			trustedAccountId: me.account,
			roleName: connection.credential.roleName,
		});
	},
);

const nameOf = (id: string) => id.replace(/^aws:/u, "");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Assume the role, retrying briefly since a role made moments ago is not yet visible everywhere. Records the outcome either way. */
async function tryVerify(
	connection: AwsConnection,
	accountId: string,
	attempts = 1,
): Promise<AwsConnection> {
	const roleArn = `arn:aws:iam::${accountId}:role/${connection.credential.roleName}`;
	let error = "";
	for (let attempt = 0; attempt < attempts; attempt++) {
		try {
			const who = await awsAccess.assumeRole(
				roleArn,
				connection.credential.externalId,
			);
			const { lastError: _cleared, ...clean } = connection;
			const verified: NewConnectionOf<"aws"> = {
				...clean,
				status: "verified",
				verifiedAt: clock.iso(),
				credential: {
					...connection.credential,
					accountId: who.account,
					roleArn,
				},
			};
			await connections.put(verified);
			// If the workspace has no AWS host connection yet, default to the first verified AWS account.
			const wsId = currentWorkspaceId();
			const settings = await controlStore.getWorkspaceSettings(wsId);
			if (!settings.awsHostConnectionId) {
				await controlStore.upsertWorkspaceSettings(wsId, {
					awsHostConnectionId: verified.id,
				});
			}
			return verified;
		} catch (failure) {
			error = (failure as Error).message;
			if (attempt + 1 < attempts) await sleep(5_000);
		}
	}
	const failed: NewConnectionOf<"aws"> = {
		...connection,
		status: "failed",
		lastError: error,
		credential: { ...connection.credential, accountId, roleArn },
	};
	await connections.put(failed);
	return failed;
}

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

/**
 * The stack's custom resource calls this with the account id once the role exists.
 * In multi-tenant mode, routes to the owning workspace via `aws_announcements`
 * indexed by SHA-256(externalId).
 */
export const announceAws = api(
	{
		mode: "raw",
		expose: true,
		method: "POST",
		path: "/accounts/:name/announce",
	},
	async (request) => {
		const name = decodeURIComponent(
			new URL(request.url).pathname.split("/").at(-2) ?? "",
		);
		let body: { externalId?: unknown; accountId?: unknown };
		try {
			body = (await request.json()) as typeof body;
		} catch {
			return json(400, { error: "bad_request" });
		}
		if (typeof body.externalId !== "string" || !body.externalId)
			return json(401, { error: "unauthorized" });
		const binding = await controlStore.lookupAwsAnnouncement(body.externalId);
		const workspaceId = binding?.workspaceId ?? currentWorkspaceId();
		return withWorkspace(workspaceId, async () => {
			const connection = await readAws(name);
			const presented = Buffer.from(body.externalId as string);
			const expected = Buffer.from(connection?.credential.externalId ?? "");
			if (
				!connection ||
				presented.length !== expected.length ||
				!timingSafeEqual(presented, expected)
			)
				return json(401, { error: "unauthorized" });
			if (
				typeof body.accountId !== "string" ||
				!/^\d{12}$/u.test(body.accountId)
			)
				return json(400, { error: "bad_request" });
			if (connection.status === "verified")
				return json(200, { ok: true, already: true });
			const result = await tryVerify(connection, body.accountId, 6);
			return json(200, {
				ok: result.status === "verified",
				status: result.status,
			});
		});
	},
);

/** Try the role: assume it with the external id and record which account answered. */
export const verifyAws = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/connections/:id/verify",
		errors: { unauthorized: 401, forbidden: 403, notFound: 404, notReady: 422 },
	},
	async (input: { readonly id: string; readonly accountId?: string }) => {
		const auth = await authorize("admin");
		if (!auth.ok) return auth;
		const connection = await readAws(nameOf(input.id));
		if (!connection) return fail("notFound", `No AWS connection ${input.id}`);
		const accountId = input.accountId ?? connection.credential.accountId;
		if (!accountId || !/^\d{12}$/u.test(accountId))
			return fail(
				"notReady",
				"The 12-digit id of the account the stack was created in is needed to find the role",
			);
		const result = await tryVerify(connection, accountId);
		if (result.status === "verified")
			return ok({ connection: viewConnection(result) });
		return fail(
			"notReady",
			`Could not assume ${result.credential.roleArn}: ${result.lastError}. Has the stack finished creating?`,
		);
	},
);

/** Remove an AWS connection and delete its link stack via its retained cleanup role. */
export const teardownAws = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/connections/:id/teardown",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			notFound: 404,
			notVerified: 422,
			failed: 502,
			inUse: 409,
		},
	},
	async (input: { readonly id: string }) => {
		const auth = await authorize("admin");
		if (!auth.ok) return auth;
		const connection = await readAws(nameOf(input.id));
		if (!connection) return fail("notFound", `No AWS connection ${input.id}`);
		const { roleArn, externalId, region, accountId } = connection.credential;
		if (!roleArn || connection.status !== "verified")
			return fail(
				"notVerified",
				"Only a verified connection can delete its own stack; disconnect it and delete the stack by hand",
			);
		const problems = await connectionRemovalProblems(connection.id);
		if (problems.length > 0)
			return fail(
				"inUse",
				`${connection.id} is still in use, so its account's link stays: ${problems.join(" ")}`,
				problems,
			);
		const stackName = `telos-link-${connection.name ?? ""}`;
		let outcome: Awaited<ReturnType<typeof awsAccess.deleteStack>>;
		try {
			outcome = await awsAccess.deleteStack(
				roleArn,
				externalId,
				region,
				stackName,
			);
		} catch (error) {
			return fail(
				"failed",
				`Could not delete ${stackName} in ${accountId ?? "that account"}: ${(error as Error).message}`,
			);
		}
		if (outcome !== "deleting") {
			await connections.remove(connection.id);
			await controlStore.deleteAwsAnnouncement(externalId);
		}
		return ok({
			outcome,
			stackName,
			region,
			accountId: accountId ?? null,
		});
	},
);
