import {
	CloudFormationClient,
	DeleteStackCommand,
	DescribeStacksCommand,
} from "@aws-sdk/client-cloudformation";
import {
	DeleteRoleCommand,
	DeleteRolePolicyCommand,
	IAMClient,
} from "@aws-sdk/client-iam";
import {
	DeleteObjectCommand,
	GetObjectCommand,
	ListObjectsV2Command,
	PutObjectCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import {
	AssumeRoleCommand,
	GetCallerIdentityCommand,
	STSClient,
} from "@aws-sdk/client-sts";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { StateLocation } from "telos/platform";
import type { AwsAccess, AwsIdentity, WorkspaceAws } from "./aws.port.ts";

type LegacySettings = {
	readonly account: string;
	readonly region: string;
	readonly bucket?: string;
};

function legacySettings():
	| (LegacySettings & { readonly bucket: string })
	| null {
	const raw = process.env.TELOS_CONSOLE_HOST;
	if (!raw) return null;
	const parsed = JSON.parse(raw) as LegacySettings;
	return {
		...parsed,
		bucket: parsed.bucket ?? `telos-${parsed.account}-${parsed.region}`,
	};
}

function consoleRegion(): string {
	return (
		process.env.TELOS_MANAGED_STATE_REGION ??
		process.env.AWS_REGION ??
		legacySettings()?.region ??
		"us-east-1"
	);
}

function assetsBucket(): string {
	const bucket =
		process.env.TELOS_ASSETS_BUCKET ??
		process.env.TELOS_MANAGED_STATE_BUCKET ??
		legacySettings()?.bucket;
	if (!bucket)
		throw new Error(
			"Neither TELOS_ASSETS_BUCKET nor TELOS_MANAGED_STATE_BUCKET is configured",
		);
	return bucket;
}

/** An assumed-role ARN names the role it came from; a plain role ARN is itself. */
export function roleArnOf(arn: string): string {
	const assumed = /^arn:aws:sts::(\d+):assumed-role\/([^/]+)\//u.exec(arn);
	return assumed ? `arn:aws:iam::${assumed[1]}:role/${assumed[2]}` : arn;
}

export class SdkAwsAccess implements AwsAccess {
	workspace(): WorkspaceAws | null {
		const legacy = legacySettings();
		if (legacy)
			return {
				account: legacy.account,
				region: legacy.region,
				bucket: legacy.bucket,
			};
		return null;
	}

	private readonly region = consoleRegion();
	private readonly sts = new STSClient({ region: this.region });
	private readonly s3 = new S3Client({ region: this.region });

	async identity() {
		const me = await this.sts.send(new GetCallerIdentityCommand({}));
		const arn = me.Arn ?? "";
		return { account: me.Account ?? "", arn, roleArn: roleArnOf(arn) };
	}

	private async credentials(
		roleArn: string,
		externalId: string,
		sessionName: string,
	) {
		const assumed = await this.sts.send(
			new AssumeRoleCommand({
				RoleArn: roleArn,
				ExternalId: externalId,
				RoleSessionName: sessionName,
				DurationSeconds: 900,
			}),
		);
		const c = assumed.Credentials;
		if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken)
			throw new Error("AssumeRole returned no credentials");
		return {
			accessKeyId: c.AccessKeyId,
			secretAccessKey: c.SecretAccessKey,
			sessionToken: c.SessionToken,
		};
	}

	async deleteStack(
		roleArn: string,
		externalId: string,
		region: string,
		stackName: string,
	) {
		const cleanupRoleArn = `${roleArn}-cleanup`;
		const cleanupRoleName = cleanupRoleArn.split("/").at(-1) ?? "";
		let cleanup: Awaited<ReturnType<SdkAwsAccess["credentials"]>>;
		try {
			cleanup = await this.credentials(
				cleanupRoleArn,
				externalId,
				"telos-console-cleanup",
			);
		} catch {
			throw new Error(
				`${stackName} has no cleanup role (${cleanupRoleName}); it was created with an older template. Delete the stack in that account by hand.`,
			);
		}
		const asCleanup = new CloudFormationClient({
			region,
			credentials: cleanup,
		});
		const status = async (): Promise<string | undefined> => {
			try {
				const result = await asCleanup.send(
					new DescribeStacksCommand({ StackName: stackName }),
				);
				return result.Stacks?.[0]?.StackStatus;
			} catch (error) {
				if (/does not exist/u.test((error as Error).message)) return undefined;
				throw error;
			}
		};
		const before = await status();
		if (before !== undefined) {
			const asLink = new CloudFormationClient({
				region,
				credentials: await this.credentials(
					roleArn,
					externalId,
					"telos-console-teardown",
				),
			});
			await asLink.send(
				new DeleteStackCommand({
					StackName: stackName,
					RoleARN: cleanupRoleArn,
				}),
			);
			for (let attempt = 0; attempt < 7; attempt++) {
				await new Promise((resolve) => setTimeout(resolve, 2500));
				const now = await status();
				if (now === undefined || now === "DELETE_COMPLETE") break;
				if (now.endsWith("FAILED"))
					throw new Error(`stack ${stackName} is ${now}`);
				if (attempt === 6) return "deleting";
			}
		}
		const iam = new IAMClient({ region, credentials: cleanup });
		await iam.send(
			new DeleteRolePolicyCommand({
				RoleName: cleanupRoleName,
				PolicyName: "telos-link-cleanup",
			}),
		);
		await iam.send(new DeleteRoleCommand({ RoleName: cleanupRoleName }));
		return before === undefined ? "missing" : "deleted";
	}

	async assumeRole(roleArn: string, externalId: string): Promise<AwsIdentity> {
		const assumed = await this.sts.send(
			new AssumeRoleCommand({
				RoleArn: roleArn,
				ExternalId: externalId,
				RoleSessionName: "telos-console-verify",
				DurationSeconds: 900,
			}),
		);
		const credentials = assumed.Credentials;
		if (
			!credentials?.AccessKeyId ||
			!credentials.SecretAccessKey ||
			!credentials.SessionToken
		)
			throw new Error("AssumeRole returned no credentials");
		const them = new STSClient({
			region: this.region,
			credentials: {
				accessKeyId: credentials.AccessKeyId,
				secretAccessKey: credentials.SecretAccessKey,
				sessionToken: credentials.SessionToken,
			},
		});
		const who = await them.send(new GetCallerIdentityCommand({}));
		return { account: who.Account ?? "", arn: who.Arn ?? "" };
	}

	async publish(
		key: string,
		body: string,
		contentType: string,
		seconds: number,
	): Promise<string> {
		const bucket = assetsBucket();
		await this.s3.send(
			new PutObjectCommand({
				Bucket: bucket,
				Key: key,
				Body: body,
				ContentType: contentType,
			}),
		);
		return getSignedUrl(
			this.s3 as unknown as Parameters<typeof getSignedUrl>[0],
			new GetObjectCommand({ Bucket: bucket, Key: key }),
			{ expiresIn: seconds },
		);
	}

	async managedStateLocation(
		workspaceId: string,
		project: string,
		stage: string,
	): Promise<Omit<StateLocation, "readObject">> {
		const bucket = process.env.TELOS_MANAGED_STATE_BUCKET;
		const roleArn = process.env.TELOS_MANAGED_STATE_ROLE_ARN;
		const kmsAlias =
			process.env.TELOS_MANAGED_STATE_KMS_ALIAS ?? "alias/telos-state";
		if (!bucket || !roleArn) {
			throw new Error(
				"Telos-managed state is not configured on this control plane (TELOS_MANAGED_STATE_BUCKET and TELOS_MANAGED_STATE_ROLE_ARN are required).",
			);
		}
		const prefix = `workspaces/${workspaceId}/state/${project}/${stage}`;
		const sessionPolicy = JSON.stringify({
			Version: "2012-10-17",
			Statement: [
				{
					Effect: "Allow",
					Action: ["s3:ListBucket"],
					Resource: `arn:aws:s3:::${bucket}`,
					Condition: {
						StringLike: { "s3:prefix": [`${prefix}/*`, `${prefix}`] },
					},
				},
				{
					Effect: "Allow",
					Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
					Resource: `arn:aws:s3:::${bucket}/${prefix}/*`,
				},
				{
					Effect: "Allow",
					Action: [
						"kms:Encrypt",
						"kms:Decrypt",
						"kms:GenerateDataKey",
						"kms:DescribeKey",
					],
					Resource: "*",
					Condition: {
						"ForAnyValue:StringLike": { "kms:ResourceAliases": [kmsAlias] },
					},
				},
				{
					Effect: "Allow",
					Action: ["kms:ListAliases", "kms:DescribeKey"],
					Resource: "*",
				},
			],
		});
		const assumed = await this.sts.send(
			new AssumeRoleCommand({
				RoleArn: roleArn,
				RoleSessionName: `telos-state-${workspaceId.slice(0, 24)}`,
				DurationSeconds: 3600,
				Policy: sessionPolicy,
			}),
		);
		const c = assumed.Credentials;
		if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken)
			throw new Error("AssumeRole for managed state returned no credentials");
		return {
			backendUrl: `s3://${bucket}/${prefix}?region=${this.region}`,
			secretsProvider: `awskms://${kmsAlias}?region=${this.region}`,
			env: {
				AWS_REGION: this.region,
				AWS_ACCESS_KEY_ID: c.AccessKeyId,
				AWS_SECRET_ACCESS_KEY: c.SecretAccessKey,
				AWS_SESSION_TOKEN: c.SessionToken,
			},
		};
	}

	async readManagedStateObject(
		workspaceId: string,
		project: string,
		stage: string,
		key: string,
	): Promise<string | undefined> {
		const bucket = process.env.TELOS_MANAGED_STATE_BUCKET;
		if (!bucket) return undefined;
		try {
			const result = await this.s3.send(
				new GetObjectCommand({
					Bucket: bucket,
					Key: `workspaces/${workspaceId}/state/${project}/${stage}/${key}`,
				}),
			);
			return await result.Body?.transformToString();
		} catch (error) {
			if ((error as { name?: string })?.name === "NoSuchKey") return undefined;
			throw error;
		}
	}

	async forgetManagedState(
		workspaceId: string,
		project: string,
		stage: string,
	): Promise<void> {
		const bucket = process.env.TELOS_MANAGED_STATE_BUCKET;
		if (!bucket) return;
		const prefix = `workspaces/${workspaceId}/state/${project}/${stage}/`;
		let token: string | undefined;
		do {
			const page = await this.s3.send(
				new ListObjectsV2Command({
					Bucket: bucket,
					Prefix: prefix,
					...(token ? { ContinuationToken: token } : {}),
				}),
			);
			for (const obj of page.Contents ?? []) {
				if (obj.Key) {
					await this.s3.send(
						new DeleteObjectCommand({ Bucket: bucket, Key: obj.Key }),
					);
				}
			}
			token = page.NextContinuationToken;
		} while (token);
	}

	async exportManagedState(
		workspaceId: string,
	): Promise<Readonly<Record<string, string>>> {
		const bucket = process.env.TELOS_MANAGED_STATE_BUCKET;
		if (!bucket) return {};
		const prefix = `workspaces/${workspaceId}/state/`;
		const out: Record<string, string> = {};
		let token: string | undefined;
		do {
			const page = await this.s3.send(
				new ListObjectsV2Command({
					Bucket: bucket,
					Prefix: prefix,
					...(token ? { ContinuationToken: token } : {}),
				}),
			);
			for (const obj of page.Contents ?? []) {
				if (!obj.Key) continue;
				const result = await this.s3.send(
					new GetObjectCommand({ Bucket: bucket, Key: obj.Key }),
				);
				const text = await result.Body?.transformToString();
				if (text !== undefined) out[obj.Key.slice(prefix.length)] = text;
			}
			token = page.NextContinuationToken;
		} while (token);
		return out;
	}
}
