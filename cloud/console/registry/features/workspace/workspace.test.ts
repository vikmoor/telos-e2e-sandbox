import { useTestApp } from "telos/testing";
import { afterEach, expect, it, vi } from "vitest";
import { FakeAwsAccess } from "~registry/ports/aws/aws.fake.ts";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import { call, SESSION_KEY } from "~registry/testing/support.ts";

const aws = new FakeAwsAccess();
const host = memoryHost();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { AwsAccess: aws, Host: host },
});
afterEach(() => vi.restoreAllMocks());
it("shows the built-in host without creating a removable connection", async () => {
	const result = await call(app, "GET", "/workspace/aws");
	expect(result.status).toBe(200);
	expect(result.body).toMatchObject({
		workspace: {
			account: "111111111111",
			region: "us-east-2",
			status: "healthy",
			roleArn: "arn:aws:iam::111111111111:role/console-role",
		},
	});
	expect(await host.secrets.list("telos-console", "connections")).toEqual([]);
});
it("keeps host details visible when credentials fail", async () => {
	vi.spyOn(aws, "identity").mockRejectedValue(new Error("credential failure"));
	const result = await call(app, "GET", "/workspace/aws");
	expect(result.body).toMatchObject({
		workspace: {
			account: "111111111111",
			status: "failed",
			roleArn: null,
			checks: expect.arrayContaining([
				expect.objectContaining({ name: "Console identity", ok: false }),
			]),
		},
	});
});
it("does not report healthy when the account mismatches or storage is inaccessible", async () => {
	vi.spyOn(aws, "identity").mockResolvedValue({
		account: "222222222222",
		arn: "arn:aws:iam::222222222222:role/wrong",
		roleArn: "arn:aws:iam::222222222222:role/wrong",
	});
	vi.spyOn(host, "check").mockResolvedValue([
		{ name: "state bucket", ok: false, detail: "Access denied" },
	]);
	const result = await call(app, "GET", "/workspace/aws");
	expect(result.body).toMatchObject({
		workspace: {
			status: "failed",
			checks: [
				expect.objectContaining({ ok: false }),
				expect.objectContaining({ ok: false }),
			],
		},
	});
});
it("does not invent an AWS account for a local workspace", async () => {
	vi.spyOn(aws, "workspace").mockReturnValue(null);
	const identity = vi.spyOn(aws, "identity");
	const result = await call(app, "GET", "/workspace/aws");
	expect(result.body).toEqual({ workspace: null });
	expect(identity).not.toHaveBeenCalled();
});
