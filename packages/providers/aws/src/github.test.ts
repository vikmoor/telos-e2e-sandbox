import { describe, expect, it } from "vitest";
import type { AwsClients, Sender } from "./clients.ts";
import {
	connectGithubOidc,
	githubTrustPolicy,
	linkCleanupPolicy,
	linkRolePolicy,
	previewRolePolicy,
} from "./github.ts";

/** In-memory IAM: dispatches on command class name, records every call. */
function fakeIam(seed: { provider?: boolean; role?: boolean } = {}) {
	const calls: { name: string; input: Record<string, unknown> }[] = [];
	let provider = seed.provider ?? false;
	let role = seed.role ?? false;
	const error = (name: string) => Object.assign(new Error(name), { name });
	const handlers: Record<string, (input: Record<string, unknown>) => unknown> =
		{
			GetOpenIDConnectProviderCommand: () => {
				if (!provider) throw error("NoSuchEntityException");
				return {};
			},
			CreateOpenIDConnectProviderCommand: () => {
				provider = true;
				return {};
			},
			GetRoleCommand: (input) => {
				if (!role) throw error("NoSuchEntityException");
				return {
					Role: { Arn: `arn:aws:iam::123456789012:role/${input.RoleName}` },
				};
			},
			CreateRoleCommand: (input) => {
				role = true;
				return {
					Role: { Arn: `arn:aws:iam::123456789012:role/${input.RoleName}` },
				};
			},
			UpdateAssumeRolePolicyCommand: () => ({}),
			PutRolePolicyCommand: () => ({}),
		};
	const iam: Sender = {
		send: async (command: {
			constructor: { name: string };
			input: Record<string, unknown>;
		}) => {
			calls.push({ name: command.constructor.name, input: command.input });
			const handler = handlers[command.constructor.name];
			if (!handler) throw new Error(`unhandled ${command.constructor.name}`);
			return handler(command.input);
		},
	};
	const unused: Sender = {
		send: async () => {
			throw new Error("unexpected");
		},
	};
	const clients: AwsClients = { iam, s3: unused, kms: unused, sts: unused };
	return { clients, calls };
}

const options = {
	account: "123456789012",
	region: "us-east-2",
	repository: "acme/shop",
	defaultBranch: "main",
	roleName: "telos-preview-shop",
	policy: { Version: "2012-10-17", Statement: [] },
};

describe("connectGithubOidc", () => {
	it("creates the provider and role on a fresh account and only refreshes them on a rerun", async () => {
		const fake = fakeIam();
		const first = await connectGithubOidc({
			...options,
			clients: fake.clients,
		});
		expect(first.roleArn).toBe(
			"arn:aws:iam::123456789012:role/telos-preview-shop",
		);
		expect(first.providerArn).toBe(
			"arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com",
		);
		expect(first.steps).toEqual([
			{
				name: "oidc provider token.actions.githubusercontent.com",
				created: true,
			},
			{ name: "role telos-preview-shop", created: true },
			{ name: "inline policy telos-preview", created: true },
		]);
		const create = fake.calls.find((call) => call.name === "CreateRoleCommand");
		const trust = JSON.parse(
			String(create?.input.AssumeRolePolicyDocument),
		) as {
			Statement: { Condition: { StringLike: Record<string, string[]> } }[];
		};
		expect(
			trust.Statement[0]?.Condition.StringLike[
				"token.actions.githubusercontent.com:sub"
			],
		).toEqual([
			"repo:acme/shop:pull_request",
			"repo:acme/shop:ref:refs/heads/main",
			"repo:acme@*/shop@*:pull_request",
			"repo:acme@*/shop@*:ref:refs/heads/main",
		]);

		fake.calls.length = 0;
		const second = await connectGithubOidc({
			...options,
			defaultBranch: "trunk",
			clients: fake.clients,
		});
		expect(second.steps.map((step) => step.created)).toEqual([
			false,
			false,
			true,
		]);
		expect(fake.calls.map((call) => call.name)).toEqual([
			"GetOpenIDConnectProviderCommand",
			"GetRoleCommand",
			"UpdateAssumeRolePolicyCommand",
			"PutRolePolicyCommand",
		]);
		expect(
			String(
				fake.calls.find((call) => call.name === "UpdateAssumeRolePolicyCommand")
					?.input.PolicyDocument,
			),
		).toContain("refs/heads/trunk");
	});
});

describe("previewRolePolicy", () => {
	it("scopes the host, IAM to app-named roles, and adds RDS and Route 53 only when used", () => {
		const base = {
			account: "123456789012",
			region: "us-east-2",
			application: "shop",
			bucket: "telos-123456789012-us-east-2",
			kmsAlias: "alias/telos",
		};
		const lean = previewRolePolicy({ ...base, rds: false, route53: false }) as {
			Statement: { Sid: string; Action: string[]; Resource: unknown }[];
		};
		const sid = (name: string) => lean.Statement.find((s) => s.Sid === name);
		expect(sid("TelosHostState")?.Resource).toEqual([
			"arn:aws:s3:::telos-123456789012-us-east-2",
			"arn:aws:s3:::telos-123456789012-us-east-2/*",
		]);
		expect(sid("AppRoles")?.Resource).toEqual([
			"arn:aws:iam::123456789012:role/shop-*-lambda-role-*",
			"arn:aws:iam::123456789012:role/shop-*-preview-router-role-*",
			"arn:aws:iam::123456789012:policy/shop-*",
		]);
		expect(sid("AppResources")?.Action).not.toContain("rds:*");
		expect(sid("AppResources")?.Action).not.toContain("route53:*");
		const full = previewRolePolicy({ ...base, rds: true, route53: true }) as {
			Statement: { Sid: string; Action: string[] }[];
		};
		const actions = full.Statement.find(
			(s) => s.Sid === "AppResources",
		)?.Action;
		expect(actions).toContain("rds:*");
		expect(actions).toContain("ec2:*");
		expect(actions).toContain("route53:*");
		expect(
			githubTrustPolicy({
				providerArn: "p",
				repository: "a/b",
				defaultBranch: "main",
			}),
		).toMatchObject({
			Statement: [{ Principal: { Federated: "p" } }],
		});
	});
});

describe("linkRolePolicy", () => {
	it("deploys any app in the linked account without touching a host, and never grants administrator", () => {
		const policy = linkRolePolicy() as {
			Statement: { Sid: string; Resource: unknown; Action: string[] }[];
		};
		expect(policy.Statement.map((s) => s.Sid)).toEqual([
			"AppResources",
			"AppTenantTables",
			"AppRoles",
			"ServiceLinkedRoles",
			"LinkStack",
			"HandOffToCleanup",
		]);
		expect(
			policy.Statement.find((s) => s.Sid === "AppRoles")?.Resource,
		).toEqual([
			"arn:aws:iam::*:role/*-*-lambda-role-*",
			"arn:aws:iam::*:role/*-*-preview-router-role-*",
			"arn:aws:iam::*:policy/*-*",
		]);
		expect(
			policy.Statement.find((s) => s.Sid === "AppTenantTables"),
		).toMatchObject({
			Resource: "arn:aws:dynamodb:*:*:table/*-*-web-*-tenants-*",
			Action: expect.arrayContaining([
				"dynamodb:CreateTable",
				"dynamodb:DeleteTable",
			]),
		});
		expect(JSON.stringify(policy)).not.toContain("AdministratorAccess");
		const cleanup = linkCleanupPolicy("telos-link-prod") as {
			Statement: { Resource: unknown; Action?: unknown }[];
		};
		expect(cleanup.Statement[1]?.Action).toContain("lambda:InvokeFunction");
		expect(cleanup.Statement[2]?.Action).toEqual([
			"cloudformation:DescribeStacks",
		]);
		expect(cleanup.Statement[0]?.Resource).toEqual([
			"arn:aws:iam::*:role/telos-link-prod",
			"arn:aws:iam::*:role/telos-link-prod-*",
		]);
	});
});
