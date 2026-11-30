import type { ConnectionView } from "telos/platform";
import { useTestApp } from "telos/testing";
import { beforeEach, expect, it } from "vitest";
import { FakeAwsAccess } from "~registry/ports/aws/aws.fake.ts";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import { call, SESSION_KEY } from "~registry/testing/support.ts";
import { connections } from "./store.ts";

const aws = new FakeAwsAccess();
const host = memoryHost();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { AwsAccess: aws, Host: host },
});
beforeEach(() => connections.reset());

const listed = async () =>
	(await call<{ connections: ConnectionView[] }>(app, "GET", "/connections"))
		.body.connections;

const externalIdOf = (quickCreateUrl: string) =>
	new URLSearchParams(new URL(quickCreateUrl).hash.split("?")[1]).get(
		"param_ExternalId",
	) ?? "";

it("connects an account: pending with a quick-create url, then verified once the role can be assumed", async () => {
	const created = await call<{
		connection: ConnectionView;
		quickCreateUrl: string;
	}>(app, "POST", "/connections/aws", { name: "prod", region: "eu-west-1" });
	expect(created.status).toBe(200);
	expect(created.body.connection).toMatchObject({
		id: "aws:prod",
		provider: "aws",
		name: "prod",
		status: "pending",
		credential: { type: "assume-role" },
		aws: { region: "eu-west-1", roleName: "telos-link-prod" },
	});
	expect(JSON.stringify(created.body)).not.toContain("externalId");
	const url = new URL(created.body.quickCreateUrl);
	expect(url.hostname).toBe("eu-west-1.console.aws.amazon.com");
	const params = new URLSearchParams(url.hash.split("?")[1]);
	expect(params.get("param_TrustedAccountId")).toBe("111111111111");
	expect(params.get("stackName")).toBe("telos-link-prod");
	const template =
		aws.published.get("console/cloudformation/telos-link.yaml") ?? "";
	expect(template).toContain("sts:ExternalId");
	expect(template).not.toContain("AdministratorAccess");
	const externalId = params.get("param_ExternalId") ?? "";
	expect(externalId).toHaveLength(48);

	expect(
		(
			await call(app, "POST", "/connections/aws", {
				name: "prod",
				region: "eu-west-1",
			})
		).status,
	).toBe(409);
	expect(
		(
			await call(app, "POST", "/connections/aws", {
				name: "Prod",
				region: "eu-west-1",
			})
		).status,
	).toBe(422);

	const early = await call(app, "POST", "/connections/aws:prod/verify", {});
	expect(early.body).toMatchObject({ error: { code: "notReady" } });
	const denied = await call(app, "POST", "/connections/aws:prod/verify", {
		accountId: "222222222222",
	});
	expect(denied.body).toMatchObject({ error: { code: "notReady" } });
	expect((await listed())[0]).toMatchObject({
		status: "failed",
		lastError: expect.any(String),
	});

	aws.acceptExternalIds.add(externalId);
	const verified = await call<{ connection: ConnectionView }>(
		app,
		"POST",
		"/connections/aws:prod/verify",
		{ accountId: "222222222222" },
	);
	expect(verified.status).toBe(200);
	expect(verified.body.connection).toMatchObject({
		status: "verified",
		aws: {
			accountId: "222222222222",
			roleArn: "arn:aws:iam::222222222222:role/telos-link-prod",
		},
	});
	expect((await listed()).map((c) => [c.id, c.status])).toEqual([
		["aws:prod", "verified"],
	]);

	const link = await call<{ quickCreateUrl: string; roleName: string }>(
		app,
		"GET",
		"/connections/aws:prod/link?origin=https://console.test/",
	);
	expect(
		new URLSearchParams(
			new URL(link.body.quickCreateUrl).hash.split("?")[1],
		).get("param_CallbackUrl"),
	).toBe("https://console.test/api/accounts/prod/announce");
	expect(link.body.roleName).toBe("telos-link-prod");
	const removed = await call<{ removed: string; aws: unknown }>(
		app,
		"DELETE",
		"/connections/aws:prod",
	);
	expect(removed.body).toEqual({
		removed: "aws:prod",
		aws: {
			stackName: "telos-link-prod",
			region: "eu-west-1",
			accountId: "222222222222",
		},
	});
	expect(await listed()).toEqual([]);
});

it("verifies itself when the stack announces the account with the right external id", async () => {
	const created = await call<{ quickCreateUrl: string }>(
		app,
		"POST",
		"/connections/aws",
		{
			name: "ops",
			region: "us-east-1",
			origin: "https://console.test",
		},
	);
	const externalId = externalIdOf(created.body.quickCreateUrl);
	const announce = (body: unknown) =>
		app.request("/accounts/ops/announce", { method: "POST", json: body });
	expect(
		(await announce({ externalId: "wrong", accountId: "333333333333" })).status,
	).toBe(401);
	expect((await announce({ externalId, accountId: "nope" })).status).toBe(400);
	aws.acceptExternalIds.add(externalId);
	const ok = await announce({ externalId, accountId: "333333333333" });
	expect(ok.status).toBe(200);
	expect(await ok.json()).toEqual({ ok: true, status: "verified" });
	expect((await listed()).find((c) => c.id === "aws:ops")).toMatchObject({
		status: "verified",
		aws: { accountId: "333333333333" },
	});
	expect(
		await (await announce({ externalId, accountId: "333333333333" })).json(),
	).toEqual({ ok: true, already: true });
	expect(
		(
			await app.request("/accounts/missing/announce", {
				method: "POST",
				json: { externalId, accountId: "333333333333" },
			})
		).status,
	).toBe(401);
});

it("tears down a verified connection's stack through its own role, and keeps the connection when that fails", async () => {
	const created = await call<{ quickCreateUrl: string }>(
		app,
		"POST",
		"/connections/aws",
		{
			name: "qa",
			region: "us-west-2",
		},
	);
	const externalId = externalIdOf(created.body.quickCreateUrl);
	expect(
		(await call(app, "POST", "/connections/aws:qa/teardown", {})).body,
	).toMatchObject({ error: { code: "notVerified" } });
	aws.acceptExternalIds.add(externalId);
	await call(app, "POST", "/connections/aws:qa/verify", {
		accountId: "444444444444",
	});

	aws.deleteOutcome = "deleting";
	const torn = await call<{ outcome: string; stackName: string }>(
		app,
		"POST",
		"/connections/aws:qa/teardown",
		{},
	);
	expect(torn.body).toEqual({
		outcome: "deleting",
		stackName: "telos-link-qa",
		region: "us-west-2",
		accountId: "444444444444",
	});
	expect(aws.deleted).toEqual([
		{
			roleArn: "arn:aws:iam::444444444444:role/telos-link-qa",
			region: "us-west-2",
			stackName: "telos-link-qa",
		},
	]);
	// Still deleting: the connection stays so teardown can be run again.
	expect((await listed()).find((c) => c.id === "aws:qa")).toBeDefined();
	aws.deleteOutcome = "deleted";
	expect(
		(
			await call<{ outcome: string }>(
				app,
				"POST",
				"/connections/aws:qa/teardown",
				{},
			)
		).body.outcome,
	).toBe("deleted");
	expect((await listed()).find((c) => c.id === "aws:qa")).toBeUndefined();
	expect(
		(await call(app, "POST", "/connections/aws:qa/teardown", {})).status,
	).toBe(404);

	// A connection whose role can no longer be assumed stays, so the person can finish by hand.
	const again = await call<{ quickCreateUrl: string }>(
		app,
		"POST",
		"/connections/aws",
		{
			name: "qa2",
			region: "us-west-2",
		},
	);
	const id2 = externalIdOf(again.body.quickCreateUrl);
	aws.acceptExternalIds.add(id2);
	await call(app, "POST", "/connections/aws:qa2/verify", {
		accountId: "555555555555",
	});
	aws.acceptExternalIds.delete(id2);
	expect(
		(await call(app, "POST", "/connections/aws:qa2/teardown", {})).body,
	).toMatchObject({ error: { code: "failed" } });
	expect((await listed()).map((c) => c.id)).toContain("aws:qa2");
});
