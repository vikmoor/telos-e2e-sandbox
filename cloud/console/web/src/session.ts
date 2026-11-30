import { ApiError, configureBrowserApi } from "telos/browser";

const WORKSPACE_STORAGE_KEY = "telos.activeWorkspace";

let activeWorkspaceSlug: string | null =
	typeof window !== "undefined"
		? window.localStorage.getItem(WORKSPACE_STORAGE_KEY)
		: null;

export function getActiveWorkspace(): string | null {
	return activeWorkspaceSlug;
}

export function setActiveWorkspace(slug: string | null): void {
	activeWorkspaceSlug = slug;
	if (typeof window !== "undefined") {
		if (slug) window.localStorage.setItem(WORKSPACE_STORAGE_KEY, slug);
		else window.localStorage.removeItem(WORKSPACE_STORAGE_KEY);
	}
}

/** Configure generated browser clients to carry cookies and the active workspace header. */
export function configure(): void {
	configureBrowserApi({
		baseUrl: "/api",
		headers: () =>
			activeWorkspaceSlug ? { "x-telos-workspace": activeWorkspaceSlug } : {},
	});
}

export type WorkspaceInfo = {
	readonly id: string;
	readonly name: string;
	readonly slug: string;
	readonly role: "owner" | "admin" | "member";
	readonly createdAt: string;
};

export type SessionInfo = {
	readonly user: {
		readonly id: string;
		readonly email: string;
		readonly name: string;
		readonly image: string | null;
	};
	readonly identity: string;
	readonly workspaces: readonly WorkspaceInfo[];
	readonly activeWorkspace: WorkspaceInfo | null;
	readonly githubOAuthEnabled: boolean;
};

/** Who the browser is signed in as, with their workspaces, or null if signed out. */
export async function currentSession(): Promise<SessionInfo | null> {
	const headers: Record<string, string> = {};
	if (activeWorkspaceSlug) headers["x-telos-workspace"] = activeWorkspaceSlug;
	const response = await fetch("/api/me", { headers });
	if (!response.ok) return null;
	const data = (await response.json()) as {
		readonly user: SessionInfo["user"];
		readonly workspaces: readonly WorkspaceInfo[];
		readonly activeWorkspace: WorkspaceInfo | null;
		readonly githubOAuthEnabled: boolean;
	};
	if (data.activeWorkspace) {
		setActiveWorkspace(data.activeWorkspace.slug);
	}
	return {
		...data,
		identity: data.user.email,
	};
}

async function parseAuthError(response: Response): Promise<string> {
	const body = (await response.json().catch(() => ({}))) as {
		message?: string;
		error?: { message?: string } | string;
	};
	if (typeof body.message === "string" && body.message) return body.message;
	if (typeof body.error === "string" && body.error) return body.error;
	if (
		body.error &&
		typeof body.error === "object" &&
		typeof body.error.message === "string"
	)
		return body.error.message;
	return `Authentication failed (${response.status})`;
}

export async function signInWithEmail(
	email: string,
	password: string,
): Promise<SessionInfo> {
	const response = await fetch("/api/auth/sign-in/email", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ email, password }),
	});
	if (!response.ok) throw new Error(await parseAuthError(response));
	const session = await currentSession();
	if (!session) throw new Error("Signed in, but could not load session.");
	return session;
}

export async function signUpWithEmail(
	name: string,
	email: string,
	password: string,
): Promise<SessionInfo> {
	const response = await fetch("/api/auth/sign-up/email", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name, email, password }),
	});
	if (!response.ok) throw new Error(await parseAuthError(response));
	const session = await currentSession();
	if (!session) throw new Error("Account created, but could not load session.");
	return session;
}

export async function signInWithGitHub(): Promise<void> {
	const callbackURL = `${location.origin}/`;
	const response = await fetch("/api/auth/sign-in/social", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ provider: "github", callbackURL }),
	});
	if (!response.ok) throw new Error(await parseAuthError(response));
	const data = (await response.json()) as { url?: string };
	if (!data.url) throw new Error("GitHub OAuth did not return a redirect URL.");
	location.href = data.url;
}

export async function signOut(): Promise<void> {
	await fetch("/api/auth/sign-out", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: "{}",
	});
	setActiveWorkspace(null);
	window.dispatchEvent(new Event("telos:signed-out"));
}

export function isUnauthorized(error: unknown): boolean {
	return error instanceof ApiError && error.code === "unauthorized";
}

export function describe(error: unknown): string {
	return error instanceof ApiError
		? `${error.code}: ${error.message}`
		: String(error);
}

/** What the server said went wrong, in its own words, for showing beside the form that caused it. */
export function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The server's error code, for the few places that act on which error it was. */
export function codeOf(error: unknown): string | null {
	return error instanceof ApiError ? error.code : null;
}
