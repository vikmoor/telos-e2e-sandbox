import { AsyncLocalStorage } from "node:async_hooks";
import { currentRequest, type IncomingRequest } from "telos/request";

/** Default workspace id used by in-process callers and single-workspace tests. */
export const DEFAULT_WORKSPACE_ID = "default";

export type WorkspaceRole = "owner" | "admin" | "member";

export type WorkspaceScope = {
	readonly workspaceId: string;
	readonly workspaceSlug?: string;
	readonly userId?: string;
	readonly role?: WorkspaceRole;
};

const workspaceStorage = new AsyncLocalStorage<WorkspaceScope>();
const requestScopes = new WeakMap<IncomingRequest, WorkspaceScope>();

/** Run `fn` scoped to a specific workspace. Every Postgres host read/write inside `fn` isolates on `workspaceId`. */
export function withWorkspace<T>(
	scope: string | WorkspaceScope,
	fn: () => T,
): T {
	const resolved: WorkspaceScope =
		typeof scope === "string" ? { workspaceId: scope } : scope;
	return workspaceStorage.run(resolved, fn);
}

/**
 * Associate a resolved workspace scope with the active HTTP request object.
 * Safe under concurrency because each HTTP request owns a distinct `IncomingRequest` instance.
 */
export function bindRequestWorkspace(
	request: IncomingRequest,
	scope: WorkspaceScope,
): void {
	requestScopes.set(request, scope);
}

/** The active workspace scope, if explicitly bound via `withWorkspace` or HTTP authorization. */
export function currentWorkspaceScope(): WorkspaceScope | undefined {
	const explicit = workspaceStorage.getStore();
	if (explicit) return explicit;
	const request = currentRequest();
	return request ? requestScopes.get(request) : undefined;
}

/**
 * The active workspace id for the current execution.
 * Falls back to `DEFAULT_WORKSPACE_ID` for in-process callers and unit tests
 * that have not entered an explicit workspace scope.
 */
export function currentWorkspaceId(): string {
	return currentWorkspaceScope()?.workspaceId ?? DEFAULT_WORKSPACE_ID;
}
