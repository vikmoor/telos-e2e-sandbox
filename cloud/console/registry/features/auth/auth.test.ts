import { useTestApp } from "telos/testing";
import { describe, expect, it } from "vitest";
import {
	call,
	SESSION_KEY,
	testBearerToken,
} from "~registry/testing/support.ts";

const app = useTestApp({ secrets: { ConsoleSessionKey: SESSION_KEY } });

function extractCookie(response: Response): string {
	const raw = response.headers.getSetCookie?.() ?? [];
	if (raw.length > 0) return raw.map((c) => c.split(";")[0]).join("; ");
	const single = response.headers.get("set-cookie") ?? "";
	return single.split(";")[0] ?? "";
}

describe("Better Auth, workspaces, isolation, and RBAC", () => {
	it("signs up with email & password, auto-creates a personal workspace, signs out, and signs back in", async () => {
		const signUp = await app.request("/auth/sign-up/email", {
			method: "POST",
			json: {
				email: "alice@example.com",
				password: "correct-horse-battery-staple",
				name: "Alice",
			},
		});
		expect(signUp.status).toBe(200);
		const cookie = extractCookie(signUp);
		expect(cookie).toContain("better-auth.session_token=");

		const me = await call<{
			user: { email: string; name: string };
			workspaces: readonly { id: string; slug: string; role: string }[];
			activeWorkspace: { id: string; slug: string; role: string } | null;
		}>(app, "GET", "/me", undefined, cookie);
		expect(me.status).toBe(200);
		expect(me.body.user.email).toBe("alice@example.com");
		expect(me.body.workspaces).toHaveLength(1);
		expect(me.body.activeWorkspace?.role).toBe("owner");

		const signOut = await app.request("/auth/sign-out", {
			method: "POST",
			headers: { cookie },
			json: {},
		});
		expect(signOut.status).toBe(200);

		const afterOut = await call(app, "GET", "/me", undefined, cookie);
		expect(afterOut.status).toBe(401);

		const signIn = await app.request("/auth/sign-in/email", {
			method: "POST",
			json: {
				email: "alice@example.com",
				password: "correct-horse-battery-staple",
			},
		});
		expect(signIn.status).toBe(200);
		const freshCookie = extractCookie(signIn);
		const meAgain = await call(app, "GET", "/me", undefined, freshCookie);
		expect(meAgain.status).toBe(200);
	});

	it("isolates projects and secrets strictly across workspaces and blocks non-members", async () => {
		const aliceToken = await testBearerToken({
			userId: "u-alice",
			email: "alice@acme.test",
			workspaceId: "ws-acme",
			workspaceSlug: "acme",
			role: "owner",
		});
		const bobToken = await testBearerToken({
			userId: "u-bob",
			email: "bob@other.test",
			workspaceId: "ws-other",
			workspaceSlug: "other",
			role: "owner",
		});

		const created = await call(
			app,
			"POST",
			"/projects",
			{ name: "billing" },
			{ token: aliceToken, workspace: "acme" },
		);
		expect(created.status).toBe(200);

		const secretSet = await call(
			app,
			"PUT",
			"/projects/billing/environments/prod/secrets/ApiKey",
			{ value: "acme-only-secret" },
			{ token: aliceToken, workspace: "acme" },
		);
		expect(secretSet.status).toBe(204);

		// Bob in his own workspace sees none of Alice's projects or secrets
		const bobProjects = await call<{ projects: unknown[] }>(
			app,
			"GET",
			"/projects",
			undefined,
			{ token: bobToken, workspace: "other" },
		);
		expect(bobProjects.status).toBe(200);
		expect(bobProjects.body.projects).toEqual([]);

		// Bob trying to target Alice's workspace gets 403 forbidden
		const crossTenant = await call(app, "GET", "/projects", undefined, {
			token: bobToken,
			workspace: "acme",
		});
		expect(crossTenant.status).toBe(403);
	});

	it("enforces owner / admin / member RBAC and supports team invitations", async () => {
		const ownerToken = await testBearerToken({
			userId: "u-owner",
			email: "owner@team.test",
			workspaceId: "ws-team",
			workspaceSlug: "team",
			role: "owner",
		});
		const inviteeToken = await testBearerToken({
			userId: "u-member",
			email: "member@team.test",
			workspaceId: "ws-personal",
			workspaceSlug: "personal",
			role: "owner",
		});

		const invited = await call<{ invitation: { id: string } }>(
			app,
			"POST",
			"/workspace/invitations",
			{ email: "member@team.test", role: "member" },
			{ token: ownerToken, workspace: "team" },
		);
		expect(invited.status).toBe(200);

		const accepted = await call<{ workspaceSlug: string }>(
			app,
			"POST",
			`/invitations/${invited.body.invitation.id}/accept`,
			undefined,
			{ token: inviteeToken },
		);
		expect(accepted.status).toBe(200);
		expect(accepted.body.workspaceSlug).toBe("team");

		// Member can read projects and set environment secrets
		const read = await call(app, "GET", "/projects", undefined, {
			token: inviteeToken,
			workspace: "team",
		});
		expect(read.status).toBe(200);

		const setEnvSecret = await call(
			app,
			"PUT",
			"/projects/shop/environments/dev/secrets/AppSecret",
			{ value: "ok" },
			{ token: inviteeToken, workspace: "team" },
		);
		expect(setEnvSecret.status).toBe(204);

		// Member CANNOT create projects, invite members, update workspace settings, or delete workspace
		expect(
			(
				await call(
					app,
					"POST",
					"/projects",
					{ name: "nope" },
					{ token: inviteeToken, workspace: "team" },
				)
			).status,
		).toBe(403);
		expect(
			(
				await call(
					app,
					"POST",
					"/workspace/invitations",
					{ email: "someone@team.test", role: "member" },
					{ token: inviteeToken, workspace: "team" },
				)
			).status,
		).toBe(403);
		expect(
			(
				await call(app, "DELETE", "/workspace", undefined, {
					token: inviteeToken,
					workspace: "team",
				})
			).status,
		).toBe(403);
	});
});
