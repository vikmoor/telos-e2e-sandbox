import {
	CreateOpenIDConnectProviderCommand,
	CreateRoleCommand,
	GetOpenIDConnectProviderCommand,
	GetRoleCommand,
	PutRolePolicyCommand,
	UpdateAssumeRolePolicyCommand,
} from "@aws-sdk/client-iam";
import { type AwsClients, awsClients, isAwsError } from "./clients.ts";

const GITHUB_OIDC_HOST = "token.actions.githubusercontent.com";

export type GithubOidcOptions = {
	readonly account: string;
	readonly region: string;
	readonly profile?: string;
	/** `owner/name` on GitHub. */
	readonly repository: string;
	/** The branch scheduled and manual runs happen on; pull-request runs are always allowed. */
	readonly defaultBranch: string;
	readonly roleName: string;
	/** The inline policy the role gets; see `previewRolePolicy`. */
	readonly policy: object;
	/** Injected for tests. */
	readonly clients?: AwsClients;
};

export type GithubOidcResult = {
	readonly providerArn: string;
	readonly roleArn: string;
	readonly steps: readonly {
		readonly name: string;
		readonly created: boolean;
	}[];
};

/**
 * The subject patterns for one repository. GitHub's subject claim now
 * carries stable ids, `repo:owner@123/name@456:...`, while older tokens
 * carried plain names; both are admitted.
 */
export function githubSubjects(
	repository: string,
	defaultBranch: string,
): readonly string[] {
	const [owner, name] = repository.split("/");
	const forms = [`repo:${repository}`, `repo:${owner}@*/${name}@*`];
	return forms.flatMap((form) => [
		`${form}:pull_request`,
		`${form}:ref:refs/heads/${defaultBranch}`,
	]);
}

/** The trust policy admitting this repository's pull-request runs and its default-branch runs. */
export function githubTrustPolicy(options: {
	readonly providerArn: string;
	readonly repository: string;
	readonly defaultBranch: string;
}): object {
	return {
		Version: "2012-10-17",
		Statement: [
			{
				Effect: "Allow",
				Principal: { Federated: options.providerArn },
				Action: "sts:AssumeRoleWithWebIdentity",
				Condition: {
					StringEquals: { [`${GITHUB_OIDC_HOST}:aud`]: "sts.amazonaws.com" },
					StringLike: {
						[`${GITHUB_OIDC_HOST}:sub`]: githubSubjects(
							options.repository,
							options.defaultBranch,
						),
					},
				},
			},
		],
	};
}

export type DeployPolicyInputs = {
	readonly account: string;
	readonly region: string;
	/** Which applications' IAM roles the deployer may manage: one app name, or "*" for any app in the account. */
	readonly application: string;
	/** The host's state bucket and key, when the deployer also writes receipts and state there. */
	readonly bucket?: string;
	readonly kmsAlias?: string;
	/** Whether stages provision RDS databases, which also need VPC security groups. */
	readonly rds: boolean;
	/** Whether Route 53 holds DNS records for the shared preview front door. */
	readonly route53: boolean;
};

/** IAM role name patterns the AWS provider creates for an application's stages. */
export function stageRolePatterns(
	account: string,
	application: string,
): readonly string[] {
	return [
		`arn:aws:iam::${account}:role/${application}-*-lambda-role-*`,
		`arn:aws:iam::${account}:role/${application}-*-preview-router-role-*`,
		`arn:aws:iam::${account}:policy/${application}-*`,
	];
}

/**
 * What deploying and destroying stages touches: the services the AWS
 * provider uses, IAM only for the roles it creates (named after the app
 * and stage), and the host's bucket and key when given. Service-level
 * rather than action-level, so a new resource in the provider does not
 * need a policy change.
 */
export function deployRolePolicy(inputs: DeployPolicyInputs): object {
	return {
		Version: "2012-10-17",
		Statement: [
			...(inputs.bucket
				? [
						{
							Sid: "TelosHostState",
							Effect: "Allow",
							Action: ["s3:*"],
							Resource: [
								`arn:aws:s3:::${inputs.bucket}`,
								`arn:aws:s3:::${inputs.bucket}/*`,
							],
						},
					]
				: []),
			...(inputs.kmsAlias
				? [
						{
							Sid: "TelosHostKey",
							Effect: "Allow",
							Action: ["kms:*"],
							Resource: "*",
							Condition: {
								"ForAnyValue:StringLike": {
									"kms:ResourceAliases": [inputs.kmsAlias],
								},
							},
						},
						{
							Sid: "TelosKeyLookup",
							Effect: "Allow",
							Action: ["kms:ListAliases", "kms:DescribeKey"],
							Resource: "*",
						},
					]
				: []),
			{
				Sid: "AppResources",
				Effect: "Allow",
				Action: [
					"lambda:*",
					"s3:*",
					"cloudfront:*",
					"cloudfront-keyvaluestore:*",
					"logs:*",
					"acm:*",
					"sts:GetCallerIdentity",
					...(inputs.rds ? ["rds:*", "ec2:*"] : []),
					...(inputs.route53 ? ["route53:*"] : []),
				],
				Resource: "*",
			},
			{
				Sid: "AppTenantTables",
				Effect: "Allow",
				Action: [
					"dynamodb:CreateTable",
					"dynamodb:DeleteTable",
					"dynamodb:Describe*",
					"dynamodb:ListTagsOfResource",
					"dynamodb:TagResource",
					"dynamodb:UntagResource",
					"dynamodb:UpdateTable",
					"dynamodb:UpdateTimeToLive",
					"dynamodb:UpdateContinuousBackups",
				],
				Resource: `arn:aws:dynamodb:*:${inputs.account}:table/${inputs.application}-*-web-*-tenants-*`,
			},
			{
				Sid: "AppRoles",
				Effect: "Allow",
				Action: ["iam:*"],
				Resource: stageRolePatterns(inputs.account, inputs.application),
			},
			{
				Sid: "ServiceLinkedRoles",
				Effect: "Allow",
				Action: ["iam:CreateServiceLinkedRole", "iam:GetRole", "iam:ListRoles"],
				Resource: "*",
			},
		],
	};
}

export type PreviewPolicyInputs = Omit<
	DeployPolicyInputs,
	"bucket" | "kmsAlias"
> & {
	readonly bucket: string;
	readonly kmsAlias: string;
};

/** The policy for a role that deploys one application's preview stages from outside, such as GitHub Actions or the console's executor. */
export function previewRolePolicy(inputs: PreviewPolicyInputs): object {
	return deployRolePolicy(inputs);
}

/**
 * The policy for a role the console assumes in a linked account to deploy
 * any application's stages there. State and secrets stay on the host, so
 * no bucket or key; the account is unknown until the stack runs, so IAM
 * patterns use a wildcard account.
 */
export function linkRolePolicy(): object {
	const policy = deployRolePolicy({
		account: "*",
		region: "*",
		application: "*",
		rds: true,
		route53: true,
	}) as { Statement: object[] };
	return {
		...policy,
		Statement: [
			...policy.Statement,
			{
				// Teardown: the console, as this role, asks CloudFormation to delete the link stack using the cleanup role.
				Sid: "LinkStack",
				Effect: "Allow",
				Action: ["cloudformation:DescribeStacks", "cloudformation:DeleteStack"],
				Resource: "arn:aws:cloudformation:*:*:stack/telos-link-*/*",
			},
			{
				Sid: "HandOffToCleanup",
				Effect: "Allow",
				Action: ["iam:PassRole"],
				Resource: "arn:aws:iam::*:role/telos-link-*-cleanup",
			},
		],
	};
}

/** What CloudFormation needs to delete a link stack: its roles, its announcer function, and the cleanup role itself. */
export function linkCleanupPolicy(roleName: string): object {
	return {
		Version: "2012-10-17",
		Statement: [
			{
				Sid: "StackRoles",
				Effect: "Allow",
				Action: [
					"iam:GetRole",
					"iam:DeleteRole",
					"iam:DeleteRolePolicy",
					"iam:DetachRolePolicy",
					"iam:ListRolePolicies",
					"iam:ListAttachedRolePolicies",
					"iam:ListInstanceProfilesForRole",
				],
				Resource: [
					`arn:aws:iam::*:role/${roleName}`,
					`arn:aws:iam::*:role/${roleName}-*`,
				],
			},
			{
				Sid: "Announcer",
				Effect: "Allow",
				// InvokeFunction: CloudFormation sends the custom resource its Delete event through this role.
				Action: [
					"lambda:GetFunction",
					"lambda:InvokeFunction",
					"lambda:DeleteFunction",
					"lambda:ListTags",
					"logs:DeleteLogGroup",
				],
				Resource: "*",
			},
			{
				// The console polls the deletion through this role, since the link role dies with the stack.
				Sid: "WatchStack",
				Effect: "Allow",
				Action: ["cloudformation:DescribeStacks"],
				Resource: "arn:aws:cloudformation:*:*:stack/telos-link-*/*",
			},
		],
	};
}

/**
 * Give a GitHub repository's Actions runs a way into this account without
 * long-lived keys: the GitHub OIDC provider (once per account) and one role
 * per repository, trusted for pull-request and default-branch runs. Safe to
 * rerun; the trust and inline policy are brought up to date.
 */
export async function connectGithubOidc(
	options: GithubOidcOptions,
): Promise<GithubOidcResult> {
	const clients =
		options.clients ?? awsClients(options.region, options.profile);
	const steps: { name: string; created: boolean }[] = [];
	const providerArn = `arn:aws:iam::${options.account}:oidc-provider/${GITHUB_OIDC_HOST}`;
	try {
		await clients.iam.send(
			new GetOpenIDConnectProviderCommand({
				OpenIDConnectProviderArn: providerArn,
			}),
		);
		steps.push({ name: `oidc provider ${GITHUB_OIDC_HOST}`, created: false });
	} catch (error) {
		if (!isAwsError(error, "NoSuchEntityException", "NoSuchEntity"))
			throw error;
		await clients.iam.send(
			new CreateOpenIDConnectProviderCommand({
				Url: `https://${GITHUB_OIDC_HOST}`,
				ClientIDList: ["sts.amazonaws.com"],
			}),
		);
		steps.push({ name: `oidc provider ${GITHUB_OIDC_HOST}`, created: true });
	}
	const trust = JSON.stringify(
		githubTrustPolicy({
			providerArn,
			repository: options.repository,
			defaultBranch: options.defaultBranch,
		}),
	);
	let roleArn: string;
	try {
		const existing = (await clients.iam.send(
			new GetRoleCommand({ RoleName: options.roleName }),
		)) as { Role?: { Arn?: string } };
		roleArn =
			existing.Role?.Arn ??
			`arn:aws:iam::${options.account}:role/${options.roleName}`;
		await clients.iam.send(
			new UpdateAssumeRolePolicyCommand({
				RoleName: options.roleName,
				PolicyDocument: trust,
			}),
		);
		steps.push({ name: `role ${options.roleName}`, created: false });
	} catch (error) {
		if (!isAwsError(error, "NoSuchEntityException", "NoSuchEntity"))
			throw error;
		const created = (await clients.iam.send(
			new CreateRoleCommand({
				RoleName: options.roleName,
				AssumeRolePolicyDocument: trust,
				Description: `telos preview deploys from GitHub ${options.repository}`,
				MaxSessionDuration: 3600,
			}),
		)) as { Role?: { Arn?: string } };
		roleArn =
			created.Role?.Arn ??
			`arn:aws:iam::${options.account}:role/${options.roleName}`;
		steps.push({ name: `role ${options.roleName}`, created: true });
	}
	await clients.iam.send(
		new PutRolePolicyCommand({
			RoleName: options.roleName,
			PolicyName: "telos-preview",
			PolicyDocument: JSON.stringify(options.policy),
		}),
	);
	steps.push({ name: "inline policy telos-preview", created: true });
	return { providerArn, roleArn, steps };
}
