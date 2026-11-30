import { api } from "telos/api";
import {
	CONSOLE_RECORDS_PROJECT,
	type ConfigDocument,
	type DeploymentFootprint,
	type DeploymentReceipt,
	type PreviewRecord,
	type ResourceKind,
	type ResourceRecord,
	type StateLocation,
	type StoredConfigDocument,
	WORKSPACE_CONNECTIONS,
} from "telos/platform";
import { authorize } from "~registry/access/authorize.ts";
import {
	currentWorkspaceId,
	withWorkspace,
} from "~registry/access/workspace-context.ts";
import { awsAccess } from "~registry/ports/aws/aws.port.ts";
import {
	controlStore,
	type RunnerTokenRecord,
} from "~registry/ports/control/control.port.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import { connections } from "../connections/store.ts";

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

function bearerFromRequest(request: Request): string | undefined {
	const header = request.headers.get("authorization");
	const match = header ? /^Bearer\s+(.+)$/iu.exec(header.trim()) : null;
	return match?.[1]?.trim() || undefined;
}

function assertProjectScope(
	token: RunnerTokenRecord,
	project: string,
	allowWorkspaceConnectionsRead = false,
): void {
	if (project === token.project) return;
	if (allowWorkspaceConnectionsRead && project === CONSOLE_RECORDS_PROJECT)
		return;
	throw new ScopeError(
		`Runner token is scoped to project "${token.project}", not "${project}".`,
	);
}

class ScopeError extends Error {}

async function resolveStateLocation(
	workspaceId: string,
	project: string,
	stage: string,
): Promise<Omit<StateLocation, "readObject">> {
	const settings = await controlStore.getWorkspaceSettings(workspaceId);
	if (settings.stateBackend === "aws_s3") {
		const connId = settings.awsHostConnectionId;
		if (!connId) {
			throw new Error(
				"Workspace is configured for BYO AWS S3 state, but no AWS host connection is selected.",
			);
		}
		const conn = await connections.get(connId);
		if (
			!conn ||
			conn.provider !== "aws" ||
			conn.status !== "verified" ||
			!conn.credential.accountId
		) {
			throw new Error(
				`AWS host connection "${connId}" is not verified or missing an account id.`,
			);
		}
		const region = conn.credential.region;
		const bucket = `telos-${conn.credential.accountId}-${region}`;
		return {
			backendUrl: `s3://${bucket}/state/${project}/${stage}?region=${region}`,
			secretsProvider: `awskms://alias/telos?region=${region}`,
			env: { AWS_REGION: region },
		};
	}
	if (!awsAccess.managedStateLocation) {
		return { backendUrl: "file:///dev/null", env: {} };
	}
	return awsAccess.managedStateLocation(workspaceId, project, stage);
}

async function dispatchRpc(
	token: RunnerTokenRecord,
	method: string,
	args: readonly unknown[],
): Promise<unknown> {
	switch (method) {
		case "secrets.list": {
			const [project, stage] = args as [string, string];
			if (project === CONSOLE_RECORDS_PROJECT) {
				if (stage !== WORKSPACE_CONNECTIONS.stage)
					throw new ScopeError("Runners may only read workspace connections.");
			} else {
				assertProjectScope(token, project);
			}
			return hostPort.secrets.list(project, stage);
		}
		case "secrets.get": {
			const [project, stage, name] = args as [string, string, string];
			if (project === CONSOLE_RECORDS_PROJECT) {
				if (stage !== WORKSPACE_CONNECTIONS.stage)
					throw new ScopeError("Runners may only read workspace connections.");
			} else {
				assertProjectScope(token, project);
			}
			return hostPort.secrets.get(project, stage, name);
		}
		case "secrets.set": {
			const [project, stage, name, value] = args as [
				string,
				string,
				string,
				string,
			];
			assertProjectScope(token, project);
			return hostPort.secrets.set(project, stage, name, value);
		}
		case "secrets.unset": {
			const [project, stage, name] = args as [string, string, string];
			assertProjectScope(token, project);
			return hostPort.secrets.unset(project, stage, name);
		}
		case "secrets.compareAndSet": {
			const [project, stage, name, expected, value] = args as [
				string,
				string,
				string,
				string | null | undefined,
				string,
			];
			assertProjectScope(token, project);
			return hostPort.secrets.compareAndSet(
				project,
				stage,
				name,
				expected ?? undefined,
				value,
			);
		}
		case "records.getConfig": {
			const [project] = args as [string];
			assertProjectScope(token, project);
			return hostPort.records.getConfig(project);
		}
		case "records.putConfigIfUnchanged": {
			const [project, doc, expected] = args as [
				string,
				ConfigDocument,
				StoredConfigDocument | null | undefined,
			];
			assertProjectScope(token, project);
			return hostPort.records.putConfigIfUnchanged(
				project,
				doc,
				expected ?? undefined,
			);
		}
		case "records.putReceiptIfUnchanged": {
			const [project, receipt, expected] = args as [
				string,
				DeploymentReceipt,
				DeploymentReceipt | null | undefined,
			];
			assertProjectScope(token, project);
			return hostPort.records.putReceiptIfUnchanged(
				project,
				receipt,
				expected ?? undefined,
			);
		}
		case "records.getReceipt": {
			const [project, stage] = args as [string, string];
			assertProjectScope(token, project);
			return hostPort.records.getReceipt(project, stage);
		}
		case "records.deleteReceiptIfUnchanged": {
			const [project, expected] = args as [string, DeploymentReceipt];
			assertProjectScope(token, project);
			return hostPort.records.deleteReceiptIfUnchanged(project, expected);
		}
		case "records.listReceipts": {
			const [project] = args as [string];
			assertProjectScope(token, project);
			return hostPort.records.listReceipts(project);
		}
		case "records.listDeploys": {
			const [project, stage] = args as [string, string];
			assertProjectScope(token, project);
			return hostPort.records.listDeploys(project, stage);
		}
		case "records.putFootprint": {
			const [project, footprint] = args as [string, DeploymentFootprint];
			assertProjectScope(token, project);
			return hostPort.records.putFootprint(project, footprint);
		}
		case "records.listFootprints": {
			const [project] = args as [string];
			assertProjectScope(token, project);
			return hostPort.records.listFootprints(project);
		}
		case "records.deleteFootprint": {
			const [project, stage, attempt] = args as [string, string, string];
			assertProjectScope(token, project);
			return hostPort.records.deleteFootprint(project, stage, attempt);
		}
		case "records.putCatalog": {
			const [project, fingerprint, catalog] = args as [string, string, unknown];
			assertProjectScope(token, project);
			return hostPort.records.putCatalog(project, fingerprint, catalog);
		}
		case "records.getCatalog": {
			const [project, fingerprint] = args as [string, string];
			assertProjectScope(token, project);
			return hostPort.records.getCatalog(project, fingerprint);
		}
		case "records.putModel": {
			const [project, fingerprint, model] = args as [string, string, unknown];
			assertProjectScope(token, project);
			return hostPort.records.putModel?.(project, fingerprint, model);
		}
		case "records.getModel": {
			const [project, fingerprint] = args as [string, string];
			assertProjectScope(token, project);
			return hostPort.records.getModel?.(project, fingerprint);
		}
		case "records.putStoryboard": {
			const [project, fingerprint, storyboard] = args as [
				string,
				string,
				unknown,
			];
			assertProjectScope(token, project);
			return hostPort.records.putStoryboard?.(project, fingerprint, storyboard);
		}
		case "records.getStoryboard": {
			const [project, fingerprint] = args as [string, string];
			assertProjectScope(token, project);
			return hostPort.records.getStoryboard?.(project, fingerprint);
		}
		case "records.listProjects":
			return [token.project];
		case "records.listPreviews": {
			const [project] = args as [string];
			assertProjectScope(token, project);
			return hostPort.records.listPreviews(project);
		}
		case "records.getPreview": {
			const [project, name] = args as [string, string];
			assertProjectScope(token, project);
			return hostPort.records.getPreview(project, name);
		}
		case "records.putPreviewIfUnchanged": {
			const [project, preview, expected] = args as [
				string,
				PreviewRecord,
				PreviewRecord | null | undefined,
			];
			assertProjectScope(token, project);
			return hostPort.records.putPreviewIfUnchanged(
				project,
				preview,
				expected ?? undefined,
			);
		}
		case "records.deletePreviewIfUnchanged": {
			const [project, expected] = args as [string, PreviewRecord];
			assertProjectScope(token, project);
			return hostPort.records.deletePreviewIfUnchanged(project, expected);
		}
		case "records.listResources": {
			const [project] = args as [string];
			assertProjectScope(token, project);
			return hostPort.records.listResources(project);
		}
		case "records.getResource": {
			const [project, stage, kind, name] = args as [
				string,
				string,
				ResourceKind,
				string,
			];
			assertProjectScope(token, project);
			return hostPort.records.getResource(project, stage, kind, name);
		}
		case "records.putResourceIfUnchanged": {
			const [project, instance, expected] = args as [
				string,
				ResourceRecord,
				ResourceRecord | null | undefined,
			];
			assertProjectScope(token, project);
			return hostPort.records.putResourceIfUnchanged(
				project,
				instance,
				expected ?? undefined,
			);
		}
		case "records.deleteResourceIfUnchanged": {
			const [project, expected] = args as [string, ResourceRecord];
			assertProjectScope(token, project);
			return hostPort.records.deleteResourceIfUnchanged(project, expected);
		}
		case "state": {
			const [project, stage] = args as [string, string];
			assertProjectScope(token, project);
			return resolveStateLocation(token.workspaceId, project, stage);
		}
		case "state.readObject": {
			const [project, stage, key] = args as [string, string, string];
			assertProjectScope(token, project);
			return awsAccess.readManagedStateObject?.(
				token.workspaceId,
				project,
				stage,
				key,
			);
		}
		case "forgetState": {
			const [project, stage] = args as [string, string];
			assertProjectScope(token, project);
			return awsAccess.forgetManagedState?.(token.workspaceId, project, stage);
		}
		case "check":
			return hostPort.check();
		default:
			throw new ScopeError(`Unknown runner RPC method "${method}".`);
	}
}

/**
 * Job-scoped Runner API used by `RemoteHost` inside CodeBuild, GitHub Actions,
 * and self-hosted runners. Authenticated strictly by a short-lived `runner_tokens`
 * bearer token scoped to one `(workspaceId, project, jobId)`.
 */
export const runnerRpc = api(
	{ mode: "raw", expose: true, method: "POST", path: "/runner/rpc" },
	async (request) => {
		const bearer = bearerFromRequest(request);
		if (!bearer)
			return json(401, {
				ok: false,
				code: "unauthorized",
				error: "Missing runner bearer token.",
			});
		const record = await controlStore.verifyRunnerToken(bearer);
		if (!record)
			return json(401, {
				ok: false,
				code: "unauthorized",
				error: "Invalid, expired, or revoked runner token.",
			});
		let body: { method?: unknown; args?: unknown };
		try {
			body = (await request.json()) as typeof body;
		} catch {
			return json(400, {
				ok: false,
				code: "bad_request",
				error: "Invalid JSON body.",
			});
		}
		if (typeof body.method !== "string" || !Array.isArray(body.args)) {
			return json(400, {
				ok: false,
				code: "bad_request",
				error: "Expected { method: string, args: unknown[] }.",
			});
		}
		try {
			const value = await withWorkspace(record.workspaceId, () =>
				dispatchRpc(record, body.method as string, body.args as unknown[]),
			);
			return json(200, { ok: true, value: value ?? null });
		} catch (error) {
			if (error instanceof ScopeError) {
				return json(403, {
					ok: false,
					code: "forbidden",
					error: error.message,
				});
			}
			return json(500, {
				ok: false,
				code: "internal",
				error: error instanceof Error ? error.message : String(error),
			});
		}
	},
);

/**
 * One-click state & control-plane export for workspace portability (escape hatch).
 * Exports workspace settings, project configs, resources, previews, receipts, and
 * Telos-managed Pulumi state files as a JSON archive. Requires `admin` role.
 */
export const exportWorkspaceState = api(
	{
		mode: "raw",
		expose: true,
		method: "GET",
		path: "/workspace/state/export",
	},
	async () => {
		const auth = await authorize("admin");
		if (!auth.ok) {
			return json(auth.kind === "forbidden" ? 403 : 401, {
				error: { code: auth.kind, message: auth.message },
			});
		}
		const workspaceId = currentWorkspaceId();
		const slug = auth.value?.workspaceSlug ?? workspaceId;
		const settings = await controlStore.getWorkspaceSettings(workspaceId);
		const projectNames = await hostPort.records.listProjects();
		const projects: Record<string, unknown> = {};
		for (const project of projectNames) {
			const [config, receipts, previews, resources, footprints] =
				await Promise.all([
					hostPort.records.getConfig(project),
					hostPort.records.listReceipts(project),
					hostPort.records.listPreviews(project),
					hostPort.records.listResources(project),
					hostPort.records.listFootprints(project),
				]);
			projects[project] = { config, receipts, previews, resources, footprints };
		}
		const managedState =
			settings.stateBackend === "telos_managed" && awsAccess.exportManagedState
				? await awsAccess.exportManagedState(workspaceId)
				: {};
		const payload = {
			version: 1,
			exportedAt: new Date().toISOString(),
			workspaceId,
			workspaceSlug: slug,
			settings,
			projects,
			managedState,
		};
		return new Response(JSON.stringify(payload, null, 2), {
			status: 200,
			headers: {
				"content-type": "application/json; charset=utf-8",
				"content-disposition": `attachment; filename="telos-workspace-${slug}-export.json"`,
			},
		});
	},
);
