import { createHmac } from "node:crypto";
import { useTestApp } from "telos/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeAwsAccess } from "~registry/ports/aws/aws.fake.ts";
import { controlStore } from "~registry/ports/control/control.port.ts";
import { FakeGitHub } from "~registry/ports/github/github.fake.ts";
import {
	call,
	SESSION_KEY,
	testBearerToken,
} from "~registry/testing/support.ts";

const aws = new FakeAwsAccess();
const gh = new FakeGitHub();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { AwsAccess: aws, GitHub: gh },
});

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("Hosted Official GitHub App, multi-tenant AWS announce, and multi-tenant reconcile", () => {
	it("links the official GitHub App with signed state and routes webhooks by installation_id", async () => {
		vi.stubEnv("TELOS_GITHUB_APP_ID", "9999");
		vi.stubEnv("TELOS_GITHUB_APP_SLUG", "telos-cloud");
		vi.stubEnv(
			"TELOS_GITHUB_APP_PEM",
			"-----BEGIN RSA PRIVATE KEY-----\nfake\n-----END RSA PRIVATE KEY-----",
		);
		vi.stubEnv("TELOS_GITHUB_WEBHOOK_SECRET", "official-hook-secret");

		const alphaToken = await testBearerToken({
			userId: "u-alpha",
			email: "alpha@test.dev",
			workspaceId: "ws-alpha",
			workspaceSlug: "alpha",
			role: "admin",
		});
		const betaToken = await testBearerToken({
			userId: "u-beta",
			email: "beta@test.dev",
			workspaceId: "ws-beta",
			workspaceSlug: "beta",
			role: "admin",
		});

		const start = await call<{
			mode: string;
			appSlug: string;
			installUrl: string;
		}>(app, "GET", "/github/install-url", undefined, {
			token: alphaToken,
			workspace: "alpha",
		});
		expect(start.status).toBe(200);
		expect(start.body.mode).toBe("official");
		expect(start.body.appSlug).toBe("telos-cloud");
		const state = new URL(start.body.installUrl).searchParams.get("state");
		expect(state).toBeTruthy();

		// Another workspace cannot replay Alpha's state token
		const replay = await call(
			app,
			"POST",
			"/github/install-complete",
			{ installationId: 777, state },
			{ token: betaToken, workspace: "beta" },
		);
		expect(replay.status).toBe(403);

		// Alpha completes installation
		const completed = await call<{
			installation: { id: number; account: string };
		}>(
			app,
			"POST",
			"/github/install-complete",
			{ installationId: 777, state },
			{ token: alphaToken, workspace: "alpha" },
		);
		expect(completed.status).toBe(200);
		expect(completed.body.installation.id).toBe(777);
		expect(completed.body.installation.account).toBe("acme");

		// Webhook for installation 777 routes cleanly to ws-alpha
		const payload = JSON.stringify({
			action: "opened",
			installation: { id: 777, account: { login: "acme" } },
			repository: { full_name: "acme/shop" },
		});
		const sig = `sha256=${createHmac("sha256", "official-hook-secret").update(payload).digest("hex")}`;
		const hook = await app.request("/github/webhook", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-github-event": "pull_request",
				"x-hub-signature-256": sig,
			},
			body: payload,
		});
		expect(hook.status).toBe(202);
		expect(await hook.json()).toEqual({
			accepted: true,
			workspaceId: "ws-alpha",
		});
	});

	it("routes CloudFormation AWS announcements to the owning workspace and auto-sets awsHostConnectionId", async () => {
		const token = await testBearerToken({
			userId: "u-aws",
			email: "aws@test.dev",
			workspaceId: "ws-aws",
			workspaceSlug: "aws-ws",
			role: "admin",
		});

		const started = await call<{
			connection: { id: string; status: string };
			quickCreateUrl: string;
		}>(
			app,
			"POST",
			"/connections/aws",
			{
				name: "prod",
				region: "us-east-2",
				origin: "https://console.telos.dev",
				enableWorkspaceHost: true,
			},
			{ token, workspace: "aws-ws" },
		);
		expect(started.status).toBe(200);
		expect(started.body.quickCreateUrl).toContain(
			"param_EnableWorkspaceHost=true",
		);
		const externalId = new URL(
			started.body.quickCreateUrl.replace(
				"#/stacks/quickcreate",
				"quickcreate",
			),
		).searchParams.get("param_ExternalId");
		expect(externalId).toBeTruthy();
		aws.acceptExternalIds.add(externalId as string);

		// CloudFormation custom resource calls public announce endpoint with no auth header
		const announce = await app.request("/accounts/prod/announce", {
			method: "POST",
			json: { externalId, accountId: "444455556666" },
		});
		expect(announce.status).toBe(200);
		expect(await announce.json()).toEqual({ ok: true, status: "verified" });

		// Workspace settings automatically point to aws:prod as host connection
		const settings = await controlStore.getWorkspaceSettings("ws-aws");
		expect(settings.awsHostConnectionId).toBe("aws:prod");
	});

	it("reconciles multiple workspaces independently on /internal/reconcile", async () => {
		await testBearerToken({
			userId: "u-1",
			email: "u1@test.dev",
			workspaceId: "ws-1",
			workspaceSlug: "ws-1",
			role: "owner",
		});
		await testBearerToken({
			userId: "u-2",
			email: "u2@test.dev",
			workspaceId: "ws-2",
			workspaceSlug: "ws-2",
			role: "owner",
		});

		const res = await app.request("/internal/reconcile", {
			method: "POST",
			headers: { "x-telos-schedule-key": SESSION_KEY },
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			workspaces: Record<string, { busy: boolean; problems: string[] }>;
		};
		expect(body.workspaces["ws-1"]).toEqual({ busy: false, problems: [] });
		expect(body.workspaces["ws-2"]).toEqual({ busy: false, problems: [] });
	});

	it("supports the fallback manifest GitHub App flow in a non-default workspace on Postgres", async () => {
		const token = await testBearerToken({
			userId: "u-manifest",
			email: "manifest@test.dev",
			workspaceId: "ws-manifest",
			workspaceSlug: "e2e-live",
			role: "owner",
		});

		const manifest = await call<{
			state: string;
			manifest: {
				name: string;
				hook_attributes: { url: string };
				redirect_url: string;
			};
		}>(
			app,
			"POST",
			"/github/manifest",
			{ origin: "https://console.telos.dev/" },
			{ token, workspace: "e2e-live" },
		);
		expect(manifest.status).toBe(200);
		expect(manifest.body.state).toBeTruthy();
		expect(manifest.body.manifest.name).toContain("e2e-live");
		expect(manifest.body.manifest.hook_attributes.url).toBe(
			"https://console.telos.dev/api/github/webhook?workspace=ws-manifest",
		);
		expect(manifest.body.manifest.redirect_url).toBe(
			"https://console.telos.dev/github/callback",
		);

		const completed = await call<{ slug: string }>(
			app,
			"POST",
			"/github/complete",
			{ code: "good-code" },
			{ token, workspace: "e2e-live" },
		);
		expect(completed.status).toBe(200);
		expect(completed.body.slug).toBe("telos-acme");

		// Installation webhook carries ?workspace=ws-manifest and records the installation
		const installPayload = JSON.stringify({
			action: "created",
			installation: { id: 888, account: { login: "acme" } },
		});
		const installSig = `sha256=${createHmac("sha256", "hook-secret").update(installPayload).digest("hex")}`;
		const installHook = await app.request(
			"/github/webhook?workspace=ws-manifest",
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-github-event": "installation",
					"x-hub-signature-256": installSig,
				},
				body: installPayload,
			},
		);
		expect(installHook.status).toBe(200);
		expect(await installHook.json()).toEqual({ recorded: "created" });

		// Subsequent pull_request webhook routes to ws-manifest
		const prPayload = JSON.stringify({
			action: "opened",
			installation: { id: 888, account: { login: "acme" } },
			repository: { full_name: "acme/notes" },
		});
		const prSig = `sha256=${createHmac("sha256", "hook-secret").update(prPayload).digest("hex")}`;
		const prHook = await app.request("/github/webhook?workspace=ws-manifest", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-github-event": "pull_request",
				"x-hub-signature-256": prSig,
			},
			body: prPayload,
		});
		expect(prHook.status).toBe(202);
		expect(await prHook.json()).toEqual({
			accepted: true,
			workspaceId: "ws-manifest",
		});
	});
});
