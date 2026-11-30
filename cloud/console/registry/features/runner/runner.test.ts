import { remoteHost } from "@telos/control-plane";
import { writeConnection } from "telos/platform";
import { useTestApp } from "telos/testing";
import { describe, expect, it } from "vitest";
import { withWorkspace } from "~registry/access/workspace-context.ts";
import { FakeAwsAccess } from "~registry/ports/aws/aws.fake.ts";
import { controlStore } from "~registry/ports/control/control.port.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import {
	catalogOf,
	receiptOf,
	SESSION_KEY,
	testBearerToken,
} from "~registry/testing/support.ts";

const aws = new FakeAwsAccess();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { AwsAccess: aws },
});

describe("Runner API and RemoteHost", () => {
	it("lets a job-scoped RemoteHost read/write records for its own project and blocks cross-project or console writes", async () => {
		const { token } = await controlStore.issueRunnerToken({
			workspaceId: "ws-runner",
			project: "shop",
			jobKind: "deploy",
			jobId: "run-1",
		});

		await withWorkspace("ws-runner", async () => {
			await writeConnection(hostPort, {
				id: "neon",
				provider: "neon",
				status: "verified",
				createdAt: "2026-01-01T00:00:00.000Z",
				credential: { type: "api-key", value: "neon-key-123" },
			});
		});

		const remote = remoteHost({
			apiUrl: "http://telos.test",
			token,
			fetch: (input, init) => app.fetch(String(input), init),
		});

		// Own project secrets + records work end-to-end through Postgres
		await remote.secrets.set("shop", "prod", "StripeKey", "sk_live_1");
		expect(await remote.secrets.get("shop", "prod", "StripeKey")).toBe(
			"sk_live_1",
		);
		expect(
			await remote.records.putReceiptIfUnchanged(
				"shop",
				receiptOf({ stage: "prod", runId: "run-1" }),
				undefined,
			),
		).toBe(true);
		await remote.records.putCatalog("shop", "fp-1", catalogOf());

		// Workspace connections are readable by the runner
		const connRaw = await remote.secrets.get(
			"telos-console",
			"connections",
			"connection:neon",
		);
		expect(connRaw).toContain("neon-key-123");

		// Cross-project access is strictly denied (403)
		await expect(
			remote.secrets.get("other-project", "prod", "StripeKey"),
		).rejects.toThrow(/scoped to project "shop"/u);
		await expect(
			remote.records.getReceipt("other-project", "prod"),
		).rejects.toThrow(/scoped to project "shop"/u);

		// Writing to telos-console stores is strictly denied (403)
		await expect(
			remote.secrets.set(
				"telos-console",
				"connections",
				"connection:neon",
				"{}",
			),
		).rejects.toThrow(/scoped to project "shop"/u);

		// Managed state returns workspace-and-stage-scoped STS credentials
		const state = await remote.state("shop", "prod");
		expect(state.backendUrl).toContain("workspaces/ws-runner/state/shop/prod");
		expect(state.env.AWS_SESSION_TOKEN).toContain("ws-runner-shop-prod");

		// Revoking the job token immediately blocks further calls
		await controlStore.revokeRunnerTokensForJob("ws-runner", "run-1");
		await expect(remote.records.getReceipt("shop", "prod")).rejects.toThrow(
			/Invalid, expired, or revoked/u,
		);
	});

	it("supports BYO AWS S3 state mode and admin state export", async () => {
		const adminToken = await testBearerToken({
			userId: "u-export",
			email: "admin@export.test",
			workspaceId: "ws-export",
			workspaceSlug: "export-ws",
			role: "admin",
		});

		await withWorkspace("ws-export", async () => {
			await hostPort.records.putConfigIfUnchanged(
				"shop",
				{ version: 5, environments: {} },
				undefined,
			);
			aws.managedStateObjects.set(
				"workspaces/ws-export/state/shop/prod/.pulumi/stacks/shop.json",
				'{"checkpoint":"ok"}',
			);
		});

		const exported = await app.request("/workspace/state/export", {
			method: "GET",
			headers: {
				authorization: `Bearer ${adminToken}`,
				"x-telos-workspace": "export-ws",
			},
		});
		expect(exported.status).toBe(200);
		expect(exported.headers.get("content-disposition")).toContain(
			'filename="telos-workspace-export-ws-export.json"',
		);
		const archive = (await exported.json()) as {
			workspaceId: string;
			projects: Record<string, unknown>;
			managedState: Record<string, string>;
		};
		expect(archive.workspaceId).toBe("ws-export");
		expect(archive.projects.shop).toBeDefined();
		expect(archive.managedState["shop/prod/.pulumi/stacks/shop.json"]).toBe(
			'{"checkpoint":"ok"}',
		);

		// Switch workspace to BYO AWS S3 state and verify RemoteHost.state() returns user's S3 bucket
		await withWorkspace("ws-export", async () => {
			await writeConnection(hostPort, {
				id: "aws:host",
				provider: "aws",
				name: "host",
				status: "verified",
				createdAt: "2026-01-01T00:00:00.000Z",
				credential: {
					type: "assume-role",
					region: "us-west-2",
					roleName: "telos-link-host",
					externalId: "ext-123",
					accountId: "999988887777",
					roleArn: "arn:aws:iam::999988887777:role/telos-link-host",
				},
			});
			await controlStore.upsertWorkspaceSettings("ws-export", {
				stateBackend: "aws_s3",
				awsHostConnectionId: "aws:host",
			});
		});

		const { token } = await controlStore.issueRunnerToken({
			workspaceId: "ws-export",
			project: "shop",
			jobKind: "deploy",
			jobId: "run-byo",
		});
		const remote = remoteHost({
			apiUrl: "http://telos.test",
			token,
			fetch: (input, init) => app.fetch(String(input), init),
		});
		const state = await remote.state("shop", "prod");
		expect(state.backendUrl).toBe(
			"s3://telos-999988887777-us-west-2/state/shop/prod?region=us-west-2",
		);
		expect(state.secretsProvider).toBe("awskms://alias/telos?region=us-west-2");
	});
});
