import { api, fail, ok } from "telos/api";
import { currentRequest } from "telos/request";
import {
	authorize,
	authorizeUser,
	WORKSPACE_HEADER,
} from "~registry/access/authorize.ts";
import {
	currentWorkspaceId,
	type WorkspaceRole,
} from "~registry/access/workspace-context.ts";
import { authPort } from "~registry/ports/auth/auth.port.ts";
import {
	controlStore,
	type StateBackendMode,
} from "~registry/ports/control/control.port.ts";
import { connections } from "../connections/store.ts";

/** Signed-in user profile, accessible workspaces, and resolved active workspace. */
export const getMe = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/me",
		errors: { unauthorized: 401 },
	},
	async () => {
		const auth = await authorizeUser();
		if (!auth.ok) return auth;
		if (!auth.value) {
			return ok({
				user: {
					id: "in-process",
					email: "in-process@telos.local",
					name: "In Process",
					image: null,
				},
				workspaces: [
					{
						id: currentWorkspaceId(),
						name: "Default",
						slug: currentWorkspaceId(),
						role: "owner" as const,
						createdAt: "2026-01-01T00:00:00.000Z",
					},
				],
				activeWorkspace: {
					id: currentWorkspaceId(),
					name: "Default",
					slug: currentWorkspaceId(),
					role: "owner" as const,
					createdAt: "2026-01-01T00:00:00.000Z",
				},
				githubOAuthEnabled: authPort.githubOAuthEnabled(),
			});
		}
		if (process.env.TELOS_CONSOLE_DEMO === "1") {
			const demoWs = {
				id: "demo",
				name: "Demo Workspace",
				slug: "demo",
				role: "owner" as const,
				createdAt: "2026-01-01T00:00:00.000Z",
			};
			return ok({
				user: auth.value.user,
				workspaces: [demoWs],
				activeWorkspace: demoWs,
				githubOAuthEnabled: false,
			});
		}
		const workspaces = await authPort.listUserWorkspaces(auth.value.user.id);
		const requested = currentRequest()?.headers.get(WORKSPACE_HEADER);
		const activeWorkspace =
			(requested
				? workspaces.find((w) => w.id === requested || w.slug === requested)
				: undefined) ??
			(auth.value.activeOrganizationId
				? workspaces.find((w) => w.id === auth.value?.activeOrganizationId)
				: undefined) ??
			workspaces[0] ??
			null;
		return ok({
			user: auth.value.user,
			workspaces,
			activeWorkspace,
			githubOAuthEnabled: authPort.githubOAuthEnabled(),
		});
	},
);

/** Create a new workspace owned by the signed-in user. */
export const createWorkspace = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/workspaces",
		errors: { unauthorized: 401, invalidName: 422, exists: 409 },
	},
	async (input: { readonly name: string; readonly slug: string }) => {
		const auth = await authorizeUser();
		if (!auth.ok) return auth;
		if (!auth.value)
			return fail("unauthorized", "Sign in to create a workspace.");
		const created = await authPort.createWorkspace(auth.value.user.id, input);
		if (!created.ok) return created;
		return ok({ workspace: created.value });
	},
);

/** Delete the active workspace. Requires the owner role. */
export const deleteWorkspace = api(
	{
		mode: "command",
		expose: true,
		method: "DELETE",
		path: "/workspace",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async () => {
		const auth = await authorize("owner");
		if (!auth.ok) return auth;
		await authPort.deleteWorkspace(currentWorkspaceId());
		return ok({ deleted: true });
	},
);

/** Infrastructure settings for the active workspace (state backend, AWS host connection, executor). */
export const getWorkspaceSettings = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/workspace/settings",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async () => {
		const auth = await authorize("member");
		if (!auth.ok) return auth;
		const settings = await controlStore.getWorkspaceSettings(
			currentWorkspaceId(),
		);
		return ok({
			settings,
			managedStateAvailable: Boolean(process.env.TELOS_MANAGED_STATE_BUCKET),
		});
	},
);

/** Update infrastructure settings for the active workspace (state backend, AWS host connection). */
export const updateWorkspaceSettings = api(
	{
		mode: "command",
		expose: true,
		method: "PATCH",
		path: "/workspace/settings",
		errors: { unauthorized: 401, forbidden: 403, invalid: 422 },
	},
	async (input: {
		readonly stateBackend?: StateBackendMode;
		readonly awsHostConnectionId?: string | null;
	}) => {
		const auth = await authorize("admin");
		if (!auth.ok) return auth;
		if (
			input.stateBackend !== undefined &&
			input.stateBackend !== "telos_managed" &&
			input.stateBackend !== "aws_s3"
		) {
			return fail(
				"invalid",
				'State backend must be "telos_managed" or "aws_s3".',
			);
		}
		if (input.awsHostConnectionId) {
			const conn = await connections.get(input.awsHostConnectionId);
			if (!conn || conn.provider !== "aws" || conn.status !== "verified") {
				return fail(
					"invalid",
					`AWS host connection "${input.awsHostConnectionId}" must be a verified AWS connection.`,
				);
			}
		}
		const current = await controlStore.getWorkspaceSettings(
			currentWorkspaceId(),
		);
		const nextBackend = input.stateBackend ?? current.stateBackend;
		const nextAwsHost =
			input.awsHostConnectionId !== undefined
				? input.awsHostConnectionId
				: current.awsHostConnectionId;
		if (nextBackend === "aws_s3" && !nextAwsHost) {
			return fail(
				"invalid",
				"Select a verified AWS connection as the workspace host to store Pulumi state in your own S3 bucket.",
			);
		}
		const settings = await controlStore.upsertWorkspaceSettings(
			currentWorkspaceId(),
			{
				...(input.stateBackend !== undefined
					? { stateBackend: input.stateBackend }
					: {}),
				...(input.awsHostConnectionId !== undefined
					? { awsHostConnectionId: input.awsHostConnectionId }
					: {}),
			},
		);
		return ok({ settings });
	},
);

/** Members and pending invitations for the active workspace. */
export const listWorkspaceMembers = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/workspace/members",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async () => {
		const auth = await authorize("member");
		if (!auth.ok) return auth;
		const workspaceId = currentWorkspaceId();
		const [members, invitations] = await Promise.all([
			authPort.listMembers(workspaceId),
			authPort.listInvitations(workspaceId),
		]);
		return ok({ members, invitations });
	},
);

/** Invite a teammate by email to the active workspace. */
export const inviteWorkspaceMember = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/workspace/invitations",
		errors: { unauthorized: 401, forbidden: 403, invalid: 422 },
	},
	async (input: { readonly email: string; readonly role?: WorkspaceRole }) => {
		const auth = await authorize("admin");
		if (!auth.ok) return auth;
		const email = input.email.trim().toLowerCase();
		if (!email || !email.includes("@"))
			return fail("invalid", "Enter a valid email address.");
		const role: WorkspaceRole = input.role ?? "member";
		if (role === "owner" && auth.value && auth.value.role !== "owner") {
			return fail("forbidden", "Only workspace owners can invite new owners.");
		}
		const invitation = await authPort.createInvitation({
			workspaceId: currentWorkspaceId(),
			inviterId: auth.value?.user.id ?? "in-process",
			email,
			role,
		});
		return ok({ invitation });
	},
);

/** Revoke a pending invitation. */
export const revokeWorkspaceInvitation = api(
	{
		mode: "command",
		expose: true,
		method: "DELETE",
		path: "/workspace/invitations/:id",
		errors: { unauthorized: 401, forbidden: 403, notFound: 404 },
	},
	async (input: { readonly id: string }) => {
		const auth = await authorize("admin");
		if (!auth.ok) return auth;
		const removed = await authPort.revokeInvitation(
			currentWorkspaceId(),
			input.id,
		);
		if (!removed) return fail("notFound", "Invitation not found.");
		return ok({ revoked: true });
	},
);

/** Inspect a pending invitation before accepting it. */
export const getWorkspaceInvitation = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/invitations/:id",
		errors: { unauthorized: 401, notFound: 404 },
	},
	async (input: { readonly id: string }) => {
		const auth = await authorizeUser();
		if (!auth.ok) return auth;
		const invite = await authPort.getInvitation(input.id);
		if (!invite) return fail("notFound", "Invitation not found.");
		return ok({ invitation: invite });
	},
);

/** Accept a pending invitation for the signed-in user. */
export const acceptWorkspaceInvitation = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/invitations/:id/accept",
		errors: {
			unauthorized: 401,
			notFound: 404,
			expired: 410,
			mismatch: 403,
		},
	},
	async (input: { readonly id: string }) => {
		const auth = await authorizeUser();
		if (!auth.ok) return auth;
		if (!auth.value)
			return fail("unauthorized", "Sign in to accept an invitation.");
		const accepted = await authPort.acceptInvitation(
			input.id,
			auth.value.user.id,
			auth.value.user.email,
		);
		if (!accepted.ok) return accepted;
		return ok(accepted.value);
	},
);

/** Update a workspace member's role. */
export const updateWorkspaceMemberRole = api(
	{
		mode: "command",
		expose: true,
		method: "PATCH",
		path: "/workspace/members/:id",
		errors: { unauthorized: 401, forbidden: 403, notFound: 404 },
	},
	async (input: { readonly id: string; readonly role: WorkspaceRole }) => {
		const auth = await authorize("owner");
		if (!auth.ok) return auth;
		const updated = await authPort.updateMemberRole(
			currentWorkspaceId(),
			input.id,
			input.role,
		);
		if (!updated) return fail("notFound", "Member not found.");
		return ok({ updated: true });
	},
);

/** Remove a member from the active workspace. */
export const removeWorkspaceMember = api(
	{
		mode: "command",
		expose: true,
		method: "DELETE",
		path: "/workspace/members/:id",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			notFound: 404,
			lastOwner: 409,
		},
	},
	async (input: { readonly id: string }) => {
		const auth = await authorize("admin");
		if (!auth.ok) return auth;
		const removed = await authPort.removeMember(currentWorkspaceId(), input.id);
		if (!removed.ok) return removed;
		if (!removed.value) return fail("notFound", "Member not found.");
		return ok({ removed: true });
	},
);
