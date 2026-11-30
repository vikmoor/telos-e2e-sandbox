import { IAMClient } from "@aws-sdk/client-iam";
import { KMSClient } from "@aws-sdk/client-kms";
import { S3Client } from "@aws-sdk/client-s3";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { fromIni } from "@aws-sdk/credential-providers";

/** The slice of an SDK client the host uses, so tests can substitute fakes keyed by command name. */
// biome-ignore lint/suspicious/noExplicitAny: SDK commands are heterogeneous; callers narrow the result
export type Sender = { send(command: any): Promise<any> };

export type AwsClients = {
	readonly s3: Sender;
	readonly kms: Sender;
	readonly sts: Sender;
	readonly iam: Sender;
};

export type AssumeRoleOptions = {
	readonly roleArn: string;
	readonly externalId?: string;
	readonly sessionName?: string;
	readonly durationSeconds?: number;
};

/**
 * The profile to use given the configured one. TELOS_AWS_PROFILE overrides
 * it; set it empty (or to "ambient") to use the default credential chain, as
 * in CI where the configured profile does not exist.
 */
export function effectiveProfile(configured?: string): string | undefined {
	const override = process.env.TELOS_AWS_PROFILE;
	if (override === undefined) return configured;
	return override === "" || override === "ambient" ? undefined : override;
}

/**
 * A cached STS `AssumeRole` credential provider compatible with AWS SDK v3 clients.
 * Refreshes credentials automatically 2 minutes before expiry.
 */
export function assumeRoleCredentials(
	region: string,
	options: AssumeRoleOptions,
	baseProfile?: string,
) {
	const effective = effectiveProfile(baseProfile);
	const sts = new STSClient({
		region,
		...(effective ? { credentials: fromIni({ profile: effective }) } : {}),
	});
	let cached:
		| {
				readonly accessKeyId: string;
				readonly secretAccessKey: string;
				readonly sessionToken: string;
				readonly expiration: Date;
		  }
		| undefined;

	return async () => {
		if (cached && cached.expiration.getTime() - Date.now() > 120_000) {
			return cached;
		}
		const assumed = await sts.send(
			new AssumeRoleCommand({
				RoleArn: options.roleArn,
				...(options.externalId ? { ExternalId: options.externalId } : {}),
				RoleSessionName: options.sessionName ?? "telos-control-plane",
				DurationSeconds: options.durationSeconds ?? 900,
			}),
		);
		const c = assumed.Credentials;
		if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) {
			throw new Error(`AssumeRole(${options.roleArn}) returned no credentials`);
		}
		cached = {
			accessKeyId: c.AccessKeyId,
			secretAccessKey: c.SecretAccessKey,
			sessionToken: c.SessionToken,
			expiration: c.Expiration ?? new Date(Date.now() + 900_000),
		};
		return cached;
	};
}

export function awsClients(
	region: string,
	profile?: string,
	assumeRole?: AssumeRoleOptions,
): AwsClients {
	const effective = effectiveProfile(profile);
	const credentials = assumeRole
		? assumeRoleCredentials(region, assumeRole, profile)
		: effective
			? fromIni({ profile: effective })
			: undefined;
	const config = {
		region,
		...(credentials ? { credentials } : {}),
	};
	return {
		s3: new S3Client(config),
		kms: new KMSClient(config),
		sts: new STSClient(config),
		iam: new IAMClient(config),
	};
}

export function isAwsError(
	error: unknown,
	...names: readonly string[]
): boolean {
	const name = (error as { name?: unknown } | null)?.name;
	return typeof name === "string" && names.includes(name);
}
