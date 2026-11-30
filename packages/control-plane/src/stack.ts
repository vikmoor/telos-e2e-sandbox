import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { StateLocation } from "telos/platform";
import { ensurePulumi } from "./pulumi-cli.ts";

const STATE_PROFILE = "telos-state";

/**
 * Append `awssdk=v2&profile=<profile>` to an `s3://` or `awskms://` URL so
 * Pulumi's state backend and KMS secrets provider authenticate via a dedicated
 * named profile instead of process-wide `AWS_ACCESS_KEY_ID` env vars that would
 * clobber the `aws` resource provider's deploy credentials (e.g. CodeBuild's
 * ambient container IAM role).
 */
export function withAwsStateProfile(url: string, profile: string): string {
	if (!url.startsWith("s3://") && !url.startsWith("awskms://")) return url;
	const parsed = new URL(url);
	parsed.searchParams.set("awssdk", "v2");
	parsed.searchParams.set("profile", profile);
	return parsed.toString();
}

/**
 * Isolate explicit AWS state credentials (such as Telos-managed STS-scoped
 * credentials) into a private named profile in `AWS_SHARED_CREDENTIALS_FILE`,
 * keeping `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`/`AWS_SESSION_TOKEN` out
 * of the Pulumi process environment so `pulumi-resource-aws` deploys with the
 * runner's own ambient or configured AWS credentials.
 */
export function isolateAwsStateCredentials(
	workDir: string,
	state: StateLocation,
): {
	readonly backendUrl: string;
	readonly secretsProvider?: string;
	readonly env: Record<string, string>;
	readonly stateProfile?: string;
} {
	const accessKey = state.env.AWS_ACCESS_KEY_ID;
	const secretKey = state.env.AWS_SECRET_ACCESS_KEY;
	if (!accessKey || !secretKey || !state.backendUrl.startsWith("s3://")) {
		return {
			backendUrl: state.backendUrl,
			...(state.secretsProvider
				? { secretsProvider: state.secretsProvider }
				: {}),
			env: { ...state.env },
		};
	}

	const existingPath =
		process.env.AWS_SHARED_CREDENTIALS_FILE ??
		join(homedir(), ".aws", "credentials");
	let base = "";
	if (existsSync(existingPath)) {
		// Preserve any existing user profiles while replacing any prior [telos-state] block.
		base = readFileSync(existingPath, "utf8")
			.replace(new RegExp(`\\[${STATE_PROFILE}\\][^\\[]*`, "gu"), "")
			.trimEnd();
	}

	const lines = [
		`[${STATE_PROFILE}]`,
		`aws_access_key_id = ${accessKey}`,
		`aws_secret_access_key = ${secretKey}`,
	];
	if (state.env.AWS_SESSION_TOKEN) {
		lines.push(`aws_session_token = ${state.env.AWS_SESSION_TOKEN}`);
	}
	if (state.env.AWS_REGION) {
		lines.push(`region = ${state.env.AWS_REGION}`);
	}

	mkdirSync(workDir, { recursive: true });
	const credsFile = join(workDir, ".telos-state-credentials");
	const content = `${base ? `${base}\n\n` : ""}${lines.join("\n")}\n`;
	writeFileSync(credsFile, content, { mode: 0o600 });
	chmodSync(credsFile, 0o600);

	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(state.env)) {
		if (
			key === "AWS_ACCESS_KEY_ID" ||
			key === "AWS_SECRET_ACCESS_KEY" ||
			key === "AWS_SESSION_TOKEN" ||
			key === "AWS_REGION"
		) {
			continue;
		}
		env[key] = value;
	}
	env.AWS_SHARED_CREDENTIALS_FILE = credsFile;

	return {
		backendUrl: withAwsStateProfile(state.backendUrl, STATE_PROFILE),
		...(state.secretsProvider
			? {
					secretsProvider: withAwsStateProfile(
						state.secretsProvider,
						STATE_PROFILE,
					),
				}
			: {}),
		env,
		stateProfile: STATE_PROFILE,
	};
}

type Checkpoint = {
	readonly checkpoint?: {
		readonly latest?: {
			readonly secrets_providers?: {
				readonly state?: {
					readonly url?: string;
					readonly encryptedkey?: string;
				};
			};
		};
	};
};

/** Pulumi keeps the stack config (including a KMS secrets provider and its wrapped key) here; it must persist across runs. */
export function pulumiWorkDir(stageDirectory: string): string {
	const directory = join(stageDirectory, "pulumi-work");
	mkdirSync(directory, { recursive: true });
	return directory;
}

async function readCheckpoint(
	state: StateLocation,
	project: string,
	stack: string,
): Promise<Checkpoint | undefined> {
	const key = `.pulumi/stacks/${project}/${stack}.json`;
	const url = new URL(state.backendUrl);
	if (url.protocol === "file:") {
		const path = join(url.pathname, key);
		return existsSync(path)
			? (JSON.parse(readFileSync(path, "utf8")) as Checkpoint)
			: undefined;
	}
	const text = await state.readObject?.(key);
	return text ? (JSON.parse(text) as Checkpoint) : undefined;
}

/**
 * Pulumi keeps a stack's secrets provider and its wrapped data key in
 * `Pulumi.<stack>.yaml` beside the program, not in the backend. If that file
 * is missing (a fresh clone, a wiped work directory), rebuild it from the
 * checkpoint so the stack stays readable without a passphrase.
 */
export async function restoreStackConfig(options: {
	readonly workDir: string;
	readonly state: StateLocation;
	readonly project: string;
	readonly stack: string;
	readonly stateProfile?: string;
}): Promise<boolean> {
	const path = join(options.workDir, `Pulumi.${options.stack}.yaml`);
	if (existsSync(path)) return false;
	const checkpoint = await readCheckpoint(
		options.state,
		options.project,
		options.stack,
	);
	const provider = checkpoint?.checkpoint?.latest?.secrets_providers;
	if (!provider?.state?.url || !provider.state.encryptedkey) return false;
	const secretsUrl = options.stateProfile
		? withAwsStateProfile(provider.state.url, options.stateProfile)
		: provider.state.url;
	writeFileSync(
		path,
		`secretsprovider: ${secretsUrl}\nencryptedkey: ${provider.state.encryptedkey}\n`,
	);
	return true;
}

/** Open (creating if needed) a Pulumi stack: the one a stage's application is realized in, or a resource instance's own. */
export async function openStack(options: {
	readonly project: string;
	/** The stack's name: a stage, or a resource instance's stack name. */
	readonly stage: string;
	readonly stageDirectory: string;
	readonly state: StateLocation;
	readonly program: () => Promise<Record<string, unknown>>;
	readonly log: (message: string) => void;
}) {
	const automation = await import("@pulumi/pulumi/automation");
	const pulumiCommand = await ensurePulumi(options.log);
	const workDir = pulumiWorkDir(options.stageDirectory);
	const isolated = isolateAwsStateCredentials(workDir, options.state);
	if (
		await restoreStackConfig({
			workDir,
			state: options.state,
			project: options.project,
			stack: options.stage,
			...(isolated.stateProfile ? { stateProfile: isolated.stateProfile } : {}),
		})
	) {
		options.log(
			"restored the stack's secrets configuration from the checkpoint",
		);
	}
	return automation.LocalWorkspace.createOrSelectStack(
		{
			stackName: options.stage,
			projectName: options.project,
			program: options.program,
		},
		{
			workDir,
			projectSettings: {
				name: options.project,
				runtime: "nodejs",
				backend: { url: isolated.backendUrl },
			},
			...(isolated.secretsProvider
				? { secretsProvider: isolated.secretsProvider }
				: {}),
			envVars: isolated.env,
			pulumiCommand,
		},
	);
}
