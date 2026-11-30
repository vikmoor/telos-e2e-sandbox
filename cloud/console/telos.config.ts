import { aws } from "@telos/provider-aws";
import { local } from "@telos/provider-local";
import { type TelosConfig, WORKER_PASS } from "telos/platform";

export type HostedConsoleEnvOptions = {
	readonly region: string;
	readonly profile?: string;
	readonly publicUrl?: string;
	readonly managedStateBucket: string;
	readonly managedStateRoleArn: string;
	readonly vaultKmsKeyId: string;
	readonly assetsBucket: string;
	readonly hostAccountId?: string;
	readonly allowCloudfrontOrigins?: boolean;
	readonly toolsSourceUrl?: string;
};

export function hostedConsoleAws(options: HostedConsoleEnvOptions) {
	const toolsSourceUrl =
		options.toolsSourceUrl ?? process.env.TELOS_TOOLS_SOURCE_URL;
	return aws({
		region: options.region,
		...(options.profile ? { profile: options.profile } : {}),
		memoryMb: 1024,
		timeoutSeconds: WORKER_PASS.timeoutSeconds,
		schedule: {
			expression: "rate(1 minute)",
			path: "/internal/reconcile",
			secret: "ConsoleSessionKey",
		},
		environment: {
			...(options.publicUrl ? { TELOS_PUBLIC_URL: options.publicUrl } : {}),
			...(options.allowCloudfrontOrigins
				? { TELOS_ALLOW_CLOUDFRONT_ORIGINS: "1" }
				: {}),
			TELOS_MANAGED_STATE_BUCKET: options.managedStateBucket,
			TELOS_MANAGED_STATE_REGION: options.region,
			TELOS_MANAGED_STATE_ROLE_ARN: options.managedStateRoleArn,
			TELOS_MANAGED_STATE_KMS_ALIAS: options.vaultKmsKeyId,
			TELOS_ASSETS_BUCKET: options.assetsBucket,
			TELOS_VAULT_KMS_KEY_ID: options.vaultKmsKeyId,
			...(options.hostAccountId
				? { TELOS_HOST_ACCOUNT_ID: options.hostAccountId }
				: {}),
			...(toolsSourceUrl ? { TELOS_TOOLS_SOURCE_URL: toolsSourceUrl } : {}),
			...(process.env.TELOS_GITHUB_APP_ID
				? { TELOS_GITHUB_APP_ID: process.env.TELOS_GITHUB_APP_ID }
				: {}),
			...(process.env.TELOS_GITHUB_APP_SLUG
				? { TELOS_GITHUB_APP_SLUG: process.env.TELOS_GITHUB_APP_SLUG }
				: {}),
			...(process.env.TELOS_GITHUB_CLIENT_ID
				? { TELOS_GITHUB_CLIENT_ID: process.env.TELOS_GITHUB_CLIENT_ID }
				: {}),
		},
		iamStatements: [
			{
				Sid: "ConsoleIdentity",
				Effect: "Allow",
				Action: ["sts:GetCallerIdentity"],
				Resource: "*",
			},
			{
				Sid: "CustomerLinkRoles",
				Effect: "Allow",
				Action: ["sts:AssumeRole"],
				Resource: [
					"arn:aws:iam::*:role/telos-link-*",
					options.managedStateRoleArn,
				],
			},
			{
				Sid: "ManagedStateAndAssetsBucket",
				Effect: "Allow",
				Action: [
					"s3:ListBucket",
					"s3:GetObject",
					"s3:PutObject",
					"s3:DeleteObject",
				],
				Resource: [
					`arn:aws:s3:::${options.managedStateBucket}`,
					`arn:aws:s3:::${options.managedStateBucket}/*`,
					`arn:aws:s3:::${options.assetsBucket}`,
					`arn:aws:s3:::${options.assetsBucket}/*`,
				],
			},
			{
				Sid: "VaultKmsEnvelopeEncryption",
				Effect: "Allow",
				Action: [
					"kms:Encrypt",
					"kms:Decrypt",
					"kms:GenerateDataKey",
					"kms:DescribeKey",
				],
				Resource: "*",
				Condition: {
					"ForAnyValue:StringLike": {
						"kms:ResourceAliases": [
							options.vaultKmsKeyId,
							"alias/telos",
							"alias/telos-state",
						],
					},
				},
			},
		],
	});
}

const devRegion = process.env.TELOS_DEV_REGION ?? "us-east-2";
const devAccount = process.env.TELOS_DEV_ACCOUNT ?? "578209355937";
const devBucket =
	process.env.TELOS_DEV_BUCKET ?? `telos-${devAccount}-${devRegion}`;
const devProfile = process.env.TELOS_DEV_PROFILE ?? "purposa-sandbox";

const prodRegion = process.env.TELOS_CONSOLE_REGION ?? "us-east-1";
const prodBucket =
	process.env.TELOS_MANAGED_STATE_BUCKET ?? "telos-console-managed-state";

/**
 * Hosted Telos Console deployment configuration (dogfooded as a Telos app):
 * - `local`: PGlite + Vite dev server (`telos dev`)
 * - `dev`: AWS Lambda + CloudFront (`us-east-2`, profile `telos`) + Neon Postgres
 * - `production`: AWS Lambda + CloudFront + Neon Postgres + 1-minute EventBridge sweep
 */
export default {
	environments: {
		local: {
			provider: local(),
		},
		dev: {
			provider: hostedConsoleAws({
				region: devRegion,
				profile: devProfile,
				...(process.env.TELOS_PUBLIC_URL
					? { publicUrl: process.env.TELOS_PUBLIC_URL }
					: {}),
				managedStateBucket: devBucket,
				managedStateRoleArn:
					process.env.TELOS_MANAGED_STATE_ROLE_ARN ??
					`arn:aws:iam::${devAccount}:role/telos-managed-state-access`,
				vaultKmsKeyId: process.env.TELOS_VAULT_KMS_KEY_ID ?? "alias/telos",
				assetsBucket: process.env.TELOS_ASSETS_BUCKET ?? devBucket,
				hostAccountId: devAccount,
				allowCloudfrontOrigins: true,
			}),
		},
		production: {
			provider: hostedConsoleAws({
				region: prodRegion,
				publicUrl: process.env.TELOS_PUBLIC_URL ?? "https://console.telos.dev",
				managedStateBucket: prodBucket,
				managedStateRoleArn:
					process.env.TELOS_MANAGED_STATE_ROLE_ARN ??
					"arn:aws:iam::*:role/telos-managed-state-access",
				vaultKmsKeyId:
					process.env.TELOS_VAULT_KMS_KEY_ID ?? "alias/telos-vault",
				assetsBucket: process.env.TELOS_ASSETS_BUCKET ?? prodBucket,
				...(process.env.TELOS_HOST_ACCOUNT_ID
					? { hostAccountId: process.env.TELOS_HOST_ACCOUNT_ID }
					: {}),
			}),
		},
	},
} satisfies TelosConfig;
