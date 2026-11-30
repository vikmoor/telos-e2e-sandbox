import { currentRequest } from "telos/request";
import { fail, type Outcome, ok } from "telos/support";
import {
	type AuthenticatedUser,
	authPort,
} from "~registry/ports/auth/auth.port.ts";
import {
	bindRequestWorkspace,
	type WorkspaceRole,
} from "./workspace-context.ts";

export const WORKSPACE_HEADER = "x-telos-workspace";

const ROLE_RANK: Readonly<Record<WorkspaceRole, number>> = {
	member: 1,
	admin: 2,
	owner: 3,
};

export type AuthorizedSession = {
	readonly user: AuthenticatedUser;
	readonly identity: string;
	readonly workspaceId: string;
	readonly workspaceSlug: string;
	readonly role: WorkspaceRole;
	readonly expiresAt: string;
};

/**
 * Verify the HTTP caller is signed in via Better Auth (session cookie or CLI
 * bearer token), belongs to the target workspace (`X-Telos-Workspace` header,
 * session's active organization, or personal workspace), and holds at least
 * `minRole`. Binds the resolved workspace onto the current request so all
 * downstream `hostPort` and `controlStore` operations stay tenant-isolated.
 *
 * Calls with no HTTP request behind them came from inside the process
 * (reconciler, background tasks, unit tests) and are trusted.
 */
export async function authorize(
	minRole: WorkspaceRole = "member",
): Promise<
	Outcome<AuthorizedSession | undefined, "unauthorized" | "forbidden">
> {
	const request = currentRequest();
	if (!request) return ok(undefined);

	if (process.env.TELOS_CONSOLE_DEMO === "1") {
		const demo: AuthorizedSession = {
			user: {
				id: "demo-user",
				email: "local-demo@telos.dev",
				name: "Demo User",
				image: null,
			},
			identity: "local-demo@telos.dev",
			workspaceId: "demo",
			workspaceSlug: "demo",
			role: "owner",
			expiresAt: "2099-01-01T00:00:00.000Z",
		};
		bindRequestWorkspace(request, {
			workspaceId: demo.workspaceId,
			workspaceSlug: demo.workspaceSlug,
			userId: demo.user.id,
			role: demo.role,
		});
		return ok(demo);
	}

	const session = await authPort.getSession(request.headers);
	if (!session) return fail("unauthorized", "Sign in to continue.");

	const requestedWorkspace = request.headers.get(WORKSPACE_HEADER);
	const workspace = await authPort.resolveWorkspace(
		session.user.id,
		session.activeOrganizationId,
		requestedWorkspace,
	);
	if (!workspace) {
		return fail(
			"forbidden",
			requestedWorkspace
				? `You do not have access to workspace "${requestedWorkspace}".`
				: "No workspace found for this account.",
		);
	}

	if (ROLE_RANK[workspace.role] < ROLE_RANK[minRole]) {
		return fail(
			"forbidden",
			`This action requires the ${minRole} role in workspace "${workspace.slug}".`,
		);
	}

	bindRequestWorkspace(request, {
		workspaceId: workspace.id,
		workspaceSlug: workspace.slug,
		userId: session.user.id,
		role: workspace.role,
	});

	return ok({
		user: session.user,
		identity: session.user.email,
		workspaceId: workspace.id,
		workspaceSlug: workspace.slug,
		role: workspace.role,
		expiresAt: session.expiresAt,
	});
}

/**
 * Verify the caller is signed in via Better Auth, without requiring membership
 * in a specific workspace (used for `/me`, creating a workspace, or accepting
 * an invitation).
 */
export async function authorizeUser(): Promise<
	Outcome<
		| {
				readonly user: AuthenticatedUser;
				readonly activeOrganizationId: string | null;
				readonly expiresAt: string;
		  }
		| undefined,
		"unauthorized"
	>
> {
	const request = currentRequest();
	if (!request) return ok(undefined);
	if (process.env.TELOS_CONSOLE_DEMO === "1") {
		return ok({
			user: {
				id: "demo-user",
				email: "local-demo@telos.dev",
				name: "Demo User",
				image: null,
			},
			activeOrganizationId: "demo",
			expiresAt: "2099-01-01T00:00:00.000Z",
		});
	}
	const session = await authPort.getSession(request.headers);
	if (!session) return fail("unauthorized", "Sign in to continue.");
	return ok({
		user: session.user,
		activeOrganizationId: session.activeOrganizationId,
		expiresAt: session.expiresAt,
	});
}
