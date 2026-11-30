import { port } from "telos/port";
import type { Outcome } from "telos/support";
import type { WorkspaceRole } from "~registry/access/workspace-context.ts";

export type AuthenticatedUser = {
	readonly id: string;
	readonly email: string;
	readonly name: string;
	readonly image: string | null;
};

export type AuthenticatedSession = {
	readonly user: AuthenticatedUser;
	readonly sessionId: string;
	readonly activeOrganizationId: string | null;
	readonly expiresAt: string;
};

export type WorkspaceSummary = {
	readonly id: string;
	readonly name: string;
	readonly slug: string;
	readonly role: WorkspaceRole;
	readonly createdAt: string;
};

export type ResolvedWorkspace = WorkspaceSummary;

export type WorkspaceMemberView = {
	readonly id: string;
	readonly userId: string;
	readonly email: string;
	readonly name: string;
	readonly image: string | null;
	readonly role: WorkspaceRole;
	readonly createdAt: string;
};

export type WorkspaceInvitationView = {
	readonly id: string;
	readonly organizationId: string;
	readonly email: string;
	readonly role: WorkspaceRole;
	readonly status: string;
	readonly expiresAt: string;
	readonly createdAt: string;
	readonly inviterId: string;
};

export type TestSessionSeed = {
	readonly userId?: string;
	readonly email?: string;
	readonly name?: string;
	readonly workspaceId?: string;
	readonly workspaceSlug?: string;
	readonly workspaceName?: string;
	readonly role?: WorkspaceRole;
	readonly token?: string;
};

export interface AuthService {
	/** Delegate an HTTP request directly to Better Auth. */
	handle(request: Request): Promise<Response>;
	/** Resolve the Better Auth session from request headers (cookie or bearer token). */
	getSession(headers: Headers): Promise<AuthenticatedSession | null>;
	/** Resolve which workspace the user is acting in, verifying membership. */
	resolveWorkspace(
		userId: string,
		activeOrganizationId: string | null,
		requestedWorkspace?: string | null,
	): Promise<ResolvedWorkspace | null>;
	listUserWorkspaces(userId: string): Promise<readonly WorkspaceSummary[]>;
	createWorkspace(
		userId: string,
		input: { readonly name: string; readonly slug: string },
	): Promise<Outcome<WorkspaceSummary, "exists" | "invalidName">>;
	deleteWorkspace(workspaceId: string): Promise<void>;
	listMembers(workspaceId: string): Promise<readonly WorkspaceMemberView[]>;
	listInvitations(
		workspaceId: string,
	): Promise<readonly WorkspaceInvitationView[]>;
	createInvitation(input: {
		readonly workspaceId: string;
		readonly inviterId: string;
		readonly email: string;
		readonly role: WorkspaceRole;
	}): Promise<WorkspaceInvitationView>;
	getInvitation(id: string): Promise<
		| (WorkspaceInvitationView & {
				readonly workspaceName: string;
				readonly workspaceSlug: string;
		  })
		| null
	>;
	acceptInvitation(
		id: string,
		userId: string,
		userEmail: string,
	): Promise<
		Outcome<
			{ readonly workspaceId: string; readonly workspaceSlug: string },
			"notFound" | "expired" | "mismatch"
		>
	>;
	revokeInvitation(workspaceId: string, invitationId: string): Promise<boolean>;
	updateMemberRole(
		workspaceId: string,
		memberId: string,
		role: WorkspaceRole,
	): Promise<boolean>;
	removeMember(
		workspaceId: string,
		memberId: string,
	): Promise<Outcome<boolean, "lastOwner">>;
	getUserGitHubAccessToken(userId: string): Promise<string | undefined>;
	githubOAuthEnabled(): boolean;
	/** Test helper: seed a real Better Auth user, workspace, membership, and bearer session row in Postgres. */
	seedTestSession(input?: TestSessionSeed): Promise<{
		readonly token: string;
		readonly userId: string;
		readonly workspaceId: string;
		readonly workspaceSlug: string;
	}>;
}

export const authPort = port<AuthService>("Auth", {
	default: async () => (await import("./auth.better.ts")).betterAuthService(),
	local: async () => (await import("./auth.better.ts")).betterAuthService(),
	test: async () => (await import("./auth.better.ts")).betterAuthService(),
});
