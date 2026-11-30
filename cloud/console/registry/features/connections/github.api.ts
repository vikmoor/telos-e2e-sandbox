import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { api, fail, ok } from "telos/api";
import { clock } from "telos/clock";
import { sameRepository } from "telos/platform";
import { authorize } from "~registry/access/authorize.ts";
import { consoleSessionKey } from "~registry/access/secrets.ts";
import {
	currentWorkspaceId,
	currentWorkspaceScope,
	DEFAULT_WORKSPACE_ID,
	withWorkspace,
} from "~registry/access/workspace-context.ts";
import { authPort } from "~registry/ports/auth/auth.port.ts";
import { controlStore } from "~registry/ports/control/control.port.ts";
import { github } from "~registry/ports/github/github.port.ts";
import { githubStore } from "./store.ts";

/**
 * GitHub integration for the hosted Telos Console.
 *
 * Supports the official hosted Telos GitHub App configured via environment
 * variables (`TELOS_GITHUB_APP_ID`, `TELOS_GITHUB_APP_SLUG`, `TELOS_GITHUB_APP_PEM`,
 * `TELOS_GITHUB_WEBHOOK_SECRET`), routing multi-tenant webhooks by `installation_id`
 * and protecting installation linking with HMAC-signed `state` + GitHub OAuth
 * access verification. Falls back to per-workspace manifest credentials when
 * official App env vars are absent (e.g. unit tests).
 */

type OfficialAppConfig = {
	readonly id: number;
	readonly slug: string;
	readonly htmlUrl: string;
	readonly pem: string;
	readonly webhookSecret: string;
};

export function officialGitHubApp(): OfficialAppConfig | undefined {
	const rawId = process.env.TELOS_GITHUB_APP_ID?.trim();
	const slug = process.env.TELOS_GITHUB_APP_SLUG?.trim();
	const pem = process.env.TELOS_GITHUB_APP_PEM?.replace(/\\n/gu, "\n").trim();
	const webhookSecret = process.env.TELOS_GITHUB_WEBHOOK_SECRET?.trim();
	if (!rawId || !slug || !pem || !webhookSecret) return undefined;
	const id = Number(rawId);
	if (!Number.isInteger(id) || id <= 0) return undefined;
	return {
		id,
		slug,
		htmlUrl: `https://github.com/apps/${slug}`,
		pem,
		webhookSecret,
	};
}

function signInstallState(workspaceId: string, userId: string): string {
	const payload = Buffer.from(
		JSON.stringify({
			workspaceId,
			userId,
			nonce: randomBytes(12).toString("hex"),
			exp: Date.now() + 15 * 60_000,
		}),
	).toString("base64url");
	const sig = createHmac("sha256", consoleSessionKey())
		.update(`gh-install:${payload}`)
		.digest("base64url");
	return `${payload}.${sig}`;
}

function verifyInstallState(
	state: string,
	expectedWorkspaceId: string,
	expectedUserId: string,
): boolean {
	const [payload, sig] = state.split(".");
	if (!payload || !sig) return false;
	const expected = Buffer.from(
		createHmac("sha256", consoleSessionKey())
			.update(`gh-install:${payload}`)
			.digest("base64url"),
	);
	const actual = Buffer.from(sig);
	if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
		return false;
	try {
		const decoded = JSON.parse(
			Buffer.from(payload, "base64url").toString("utf8"),
		) as { workspaceId?: string; userId?: string; exp?: number };
		return (
			decoded.workspaceId === expectedWorkspaceId &&
			decoded.userId === expectedUserId &&
			typeof decoded.exp === "number" &&
			decoded.exp > Date.now()
		);
	} catch {
		return false;
	}
}

/**
 * Start installing the official Telos GitHub App for the active workspace.
 * Returns a signed `state` URL so the callback binds the installation only
 * to the requesting admin's workspace.
 */
export const githubInstallUrl = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/github/install-url",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async () => {
		const auth = await authorize("admin");
		if (!auth.ok) return auth;
		const official = officialGitHubApp();
		if (!official) {
			return ok({
				mode: "manifest" as const,
				appSlug: null as string | null,
				installUrl: null as string | null,
			});
		}
		const state = signInstallState(
			currentWorkspaceId(),
			auth.value?.user.id ?? "in-process",
		);
		const installUrl = `${official.htmlUrl}/installations/new?state=${encodeURIComponent(state)}`;
		return ok({
			mode: "official" as const,
			appSlug: official.slug,
			installUrl,
		});
	},
);

/**
 * Complete linking an official GitHub App installation to the active workspace.
 * Verifies the signed `state` token and, when the user signed in with GitHub
 * OAuth, verifies via GitHub's API that the user actually has access to
 * `installationId` (preventing installation hijack across tenants).
 */
export const githubInstallComplete = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/github/install-complete",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			rejected: 422,
			notConfigured: 503,
		},
	},
	async (input: {
		readonly installationId: number;
		readonly state: string;
	}) => {
		const auth = await authorize("admin");
		if (!auth.ok) return auth;
		const official = officialGitHubApp();
		if (!official)
			return fail(
				"notConfigured",
				"The official Telos GitHub App is not configured on this server.",
			);
		const workspaceId = currentWorkspaceId();
		const userId = auth.value?.user.id ?? "in-process";
		if (!verifyInstallState(input.state, workspaceId, userId)) {
			return fail(
				"forbidden",
				"Invalid or expired GitHub installation state. Start the install from Connections again.",
			);
		}
		// Anti-hijack check: when the user has a GitHub OAuth token, confirm they can see this installation.
		const oauthToken = await authPort.getUserGitHubAccessToken(userId);
		if (oauthToken && github.userInstallations) {
			const accessible = await github.userInstallations(oauthToken);
			if (!accessible.some((inst) => inst.id === input.installationId)) {
				return fail(
					"forbidden",
					"Your GitHub account does not have access to that installation.",
				);
			}
		}
		let accountLogin = "github";
		try {
			const token = await github.installationToken(
				{ id: official.id, pem: official.pem },
				input.installationId,
			);
			const repos = await github.installationRepositories(token);
			const owner = repos[0]?.fullName.split("/")[0];
			if (owner) accountLogin = owner;
		} catch (error) {
			return fail(
				"rejected",
				`Could not verify GitHub installation #${input.installationId}: ${(error as Error).message}`,
			);
		}
		const bound = await controlStore.bindGitHubInstallation({
			installationId: input.installationId,
			workspaceId,
			accountLogin,
			installedByUserId: userId,
		});
		await githubStore.saveApp({
			id: official.id,
			slug: official.slug,
			htmlUrl: official.htmlUrl,
			clientId: process.env.TELOS_GITHUB_CLIENT_ID ?? "",
			owner: accountLogin,
			pem: official.pem,
			webhookSecret: official.webhookSecret,
			clientSecret: "",
		});
		await githubStore.saveInstallation({
			id: bound.installationId,
			account: bound.accountLogin,
			at: bound.installedAt,
		});
		return ok({
			installation: {
				id: bound.installationId,
				account: bound.accountLogin,
				at: bound.installedAt,
			},
		});
	},
);

/** Fallback App manifest flow when official hosted GitHub App env vars are unset. */
export const githubManifest = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/github/manifest",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async (input: { readonly origin: string }) => {
		const auth = await authorize("admin");
		if (!auth.ok) return auth;
		const origin = input.origin.replace(/\/$/u, "");
		const workspaceId = currentWorkspaceId();
		const workspaceSlug = currentWorkspaceScope()?.workspaceSlug;
		const hostLabel = new URL(origin).hostname.split(".")[0] ?? "console";
		const appName = (
			workspaceSlug && workspaceSlug !== DEFAULT_WORKSPACE_ID
				? `telos-${workspaceSlug}-${hostLabel}`
				: `telos-${hostLabel}`
		).slice(0, 34);
		const webhookUrl =
			workspaceId !== DEFAULT_WORKSPACE_ID
				? `${origin}/api/github/webhook?workspace=${encodeURIComponent(workspaceId)}`
				: `${origin}/api/github/webhook`;
		const state = signInstallState(
			workspaceId,
			auth.value?.user.id ?? "in-process",
		);
		await githubStore.saveManifestState(state);
		return ok({
			state,
			manifest: {
				name: appName,
				url: origin,
				description: "Preview environments and deploys run by Telos Console.",
				hook_attributes: { url: webhookUrl, active: true },
				redirect_url: `${origin}/github/callback`,
				public: false,
				default_permissions: {
					contents: "write",
					administration: "write",
					metadata: "read",
					pull_requests: "write",
					checks: "write",
				},
				default_events: ["pull_request", "push"],
			},
		});
	},
);

/** Complete a manifest-flow App registration. */
export const githubComplete = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/github/complete",
		errors: { unauthorized: 401, forbidden: 403, rejected: 422 },
	},
	async (input: { readonly code: string }) => {
		const auth = await authorize("admin");
		if (!auth.ok) return auth;
		let registration: Awaited<ReturnType<typeof github.convertManifest>>;
		try {
			registration = await github.convertManifest(input.code);
		} catch (error) {
			return fail("rejected", (error as Error).message);
		}
		await githubStore.saveApp({
			id: registration.id,
			slug: registration.slug,
			htmlUrl: registration.htmlUrl,
			clientId: registration.clientId,
			owner: registration.owner,
			pem: registration.pem,
			webhookSecret: registration.webhookSecret,
			clientSecret: registration.clientSecret,
		});
		return ok({ slug: registration.slug, htmlUrl: registration.htmlUrl });
	},
);

/** A token for the workspace's recorded GitHub installation, or undefined when not installed. */
export async function installationToken(): Promise<string | undefined> {
	const official = officialGitHubApp();
	if (official) {
		const binding = await controlStore.getGitHubInstallationForWorkspace(
			currentWorkspaceId(),
		);
		if (binding) {
			return github.installationToken(
				{ id: official.id, pem: official.pem },
				binding.installationId,
			);
		}
	}
	const credential = await githubStore.credential();
	if (!credential?.app || !credential.installation) return undefined;
	return github.installationToken(
		{ id: credential.app.id, pem: credential.app.pem },
		credential.installation.id,
	);
}

/** The repositories the installation reaches, for picking one to connect to a project. */
export const githubRepositories = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/github/repositories",
		errors: { unauthorized: 401, forbidden: 403, notInstalled: 404 },
	},
	async () => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const token = await installationToken();
		if (!token)
			return fail(
				"notInstalled",
				"Install the GitHub App on a repository first",
			);
		return ok({ repositories: await github.installationRepositories(token) });
	},
);

/** Where telos.app.ts lives in a repository's default branch; the directories a project can point at. */
export const githubDirectories = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/github/repositories/:owner/:name/directories",
		errors: { unauthorized: 401, forbidden: 403, notInstalled: 404 },
	},
	async (input: { readonly owner: string; readonly name: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const token = await installationToken();
		if (!token)
			return fail(
				"notInstalled",
				"Install the GitHub App on a repository first",
			);
		const repository = `${input.owner}/${input.name}`;
		const branch =
			(await github.installationRepositories(token)).find((r) =>
				sameRepository(r.fullName, repository),
			)?.defaultBranch ?? "main";
		return ok({
			branch,
			directories: await github.telosDirectories(token, repository, branch),
		});
	},
);

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

function signatureOk(
	secret: string,
	body: string,
	header: string | null,
): boolean {
	if (!header?.startsWith("sha256=")) return false;
	const expected = Buffer.from(
		`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
	);
	const actual = Buffer.from(header);
	return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/**
 * Multi-tenant GitHub App webhook receiver.
 * Verifies the HMAC signature using the official App webhook secret (or
 * workspace app secret in legacy/test mode), resolves the owning workspace
 * via `github_installations`, and marks that workspace dirty for reconciliation.
 */
export const githubWebhook = api(
	{ mode: "raw", expose: true, method: "POST", path: "/github/webhook" },
	async (request) => {
		const body = await request.text();
		let payload: {
			action?: string;
			number?: number;
			repository?: { full_name: string };
			installation?: { id: number; account: { login: string } };
		};
		try {
			payload = JSON.parse(body);
		} catch {
			return json(400, { error: "invalid JSON" });
		}

		const official = officialGitHubApp();
		const binding = payload.installation
			? await controlStore.findWorkspaceByGitHubInstallation(
					payload.installation.id,
				)
			: undefined;
		const workspaceFromQuery = !official
			? new URL(request.url, "http://localhost").searchParams
					.get("workspace")
					?.trim() || undefined
			: undefined;
		const targetWorkspaceId =
			binding?.workspaceId ?? workspaceFromQuery ?? currentWorkspaceId();

		return withWorkspace(targetWorkspaceId, async () => {
			const secret =
				official?.webhookSecret ?? (await githubStore.app())?.webhookSecret;
			if (!secret) return json(404, { error: "no GitHub App registered" });
			if (
				!signatureOk(secret, body, request.headers.get("x-hub-signature-256"))
			)
				return json(401, { error: "bad signature" });

			const event = request.headers.get("x-github-event") ?? "";
			if (event === "installation" && payload.installation) {
				if (
					["created", "new_permissions_accepted", "unsuspend"].includes(
						payload.action ?? "",
					)
				) {
					if (!official || binding) {
						await githubStore.saveInstallation({
							id: payload.installation.id,
							account: payload.installation.account.login,
							at: clock.iso(),
						});
						await controlStore.bindGitHubInstallation({
							installationId: payload.installation.id,
							workspaceId: targetWorkspaceId,
							accountLogin: payload.installation.account.login,
							installedByUserId: binding?.installedByUserId ?? null,
						});
					}
				} else if (payload.action === "deleted" && binding) {
					await controlStore.unbindGitHubInstallationForWorkspace(
						binding.workspaceId,
					);
				}
				return json(200, { recorded: payload.action });
			}

			if (!["pull_request", "push"].includes(event))
				return json(200, { ignored: true });

			await controlStore.markWorkspaceDirty(targetWorkspaceId);
			return json(202, { accepted: true, workspaceId: targetWorkspaceId });
		});
	},
);
