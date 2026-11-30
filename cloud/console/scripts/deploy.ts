import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	CreateRoleCommand,
	GetRoleCommand,
	IAMClient,
	PutRolePolicyCommand,
} from "@aws-sdk/client-iam";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { buildCatalog, generate } from "@telos/compiler";
import {
	deployStage,
	provisionResource,
	readStageSecret,
} from "@telos/control-plane";
import { awsHost } from "@telos/provider-aws";
import { neon } from "@telos/provider-neon";
import {
	type BuildManifest,
	cliTakeOver,
	newClaim,
	type TelosConfig,
} from "telos/platform";
import { hostedConsoleAws } from "../telos.config.ts";

const root = resolve(import.meta.dirname, "..");

function parseFlag(name: string): string | undefined {
	const args = process.argv.slice(2);
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === `--${name}`) return args[i + 1];
		if (arg?.startsWith(`--${name}=`)) return arg.slice(name.length + 3);
	}
	return undefined;
}

function hasFlag(name: string): boolean {
	return process.argv.slice(2).includes(`--${name}`);
}

async function detectNeonOrgId(apiKey: string): Promise<string | undefined> {
	try {
		const res = await fetch(
			"https://console.neon.tech/api/v2/users/me/organizations",
			{
				headers: {
					accept: "application/json",
					authorization: `Bearer ${apiKey}`,
				},
			},
		);
		if (!res.ok) return undefined;
		const body = (await res.json()) as {
			organizations?: readonly { id: string; name?: string }[];
		};
		return body.organizations?.[0]?.id;
	} catch {
		return undefined;
	}
}

async function ensureManagedStateRole(options: {
	readonly account: string;
	readonly region: string;
	readonly bucket: string;
	readonly kmsAlias: string;
	readonly log: (message: string) => void;
}): Promise<string> {
	const roleName = "telos-managed-state-access";
	const iam = new IAMClient({ region: options.region });
	let roleArn: string;
	try {
		const existing = await iam.send(new GetRoleCommand({ RoleName: roleName }));
		roleArn =
			existing.Role?.Arn ?? `arn:aws:iam::${options.account}:role/${roleName}`;
	} catch (error) {
		const name = (error as { name?: string })?.name ?? "";
		if (!/NoSuchEntity/u.test(name)) throw error;
		const created = await iam.send(
			new CreateRoleCommand({
				RoleName: roleName,
				Description:
					"Assumed by Telos Console with workspace-scoped STS inline session policies for Telos-managed Pulumi state.",
				AssumeRolePolicyDocument: JSON.stringify({
					Version: "2012-10-17",
					Statement: [
						{
							Effect: "Allow",
							Principal: { AWS: `arn:aws:iam::${options.account}:root` },
							Action: "sts:AssumeRole",
						},
					],
				}),
			}),
		);
		roleArn =
			created.Role?.Arn ?? `arn:aws:iam::${options.account}:role/${roleName}`;
		options.log(`created IAM role ${roleName}`);
	}
	await iam.send(
		new PutRolePolicyCommand({
			RoleName: roleName,
			PolicyName: "telos-managed-state-ceiling",
			PolicyDocument: JSON.stringify({
				Version: "2012-10-17",
				Statement: [
					{
						Sid: "ManagedStateBucket",
						Effect: "Allow",
						Action: ["s3:ListBucket"],
						Resource: `arn:aws:s3:::${options.bucket}`,
						Condition: {
							StringLike: { "s3:prefix": ["workspaces/*", "workspaces"] },
						},
					},
					{
						Sid: "ManagedStateObjects",
						Effect: "Allow",
						Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
						Resource: `arn:aws:s3:::${options.bucket}/workspaces/*`,
					},
					{
						Sid: "ManagedStateKms",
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
									options.kmsAlias,
									"alias/telos",
									"alias/telos-state",
								],
							},
						},
					},
					{
						Sid: "ManagedStateKmsLookup",
						Effect: "Allow",
						Action: ["kms:ListAliases", "kms:DescribeKey"],
						Resource: "*",
					},
				],
			}),
		}),
	);
	options.log(`verified IAM role ${roleName}`);
	return roleArn;
}

async function uploadToolsTarball(options: {
	readonly region: string;
	readonly bucket: string;
	readonly log: (message: string) => void;
}): Promise<string | undefined> {
	const repoRoot = resolve(root, "../..");
	if (!existsSync(join(repoRoot, "bun.lock"))) {
		options.log("skipped tools tarball upload (no monorepo bun.lock found)");
		return undefined;
	}
	const archivePath = join(tmpdir(), `telos-tools-${Date.now()}.tgz`);
	try {
		const list = spawnSync(
			"git",
			["ls-files", "-co", "--exclude-standard", "-z"],
			{ cwd: repoRoot, maxBuffer: 64 * 1024 * 1024 },
		);
		if (list.status !== 0) {
			throw new Error(`git ls-files failed: ${list.stderr?.toString()}`);
		}
		const entries = list.stdout
			.toString("utf8")
			.split("\0")
			.filter(
				(f) =>
					f.length > 0 &&
					existsSync(join(repoRoot, f)) &&
					!f.startsWith(".telos/") &&
					!f.includes("/.telos/") &&
					!f.includes("/dist/"),
			);
		const tar = spawnSync(
			"tar",
			["-czf", archivePath, "--transform", "s,^,telos/,", "--null", "-T", "-"],
			{
				cwd: repoRoot,
				input: `${entries.join("\0")}\0`,
				maxBuffer: 64 * 1024 * 1024,
			},
		);
		if (tar.status !== 0) {
			throw new Error(`tar failed: ${tar.stderr?.toString()}`);
		}
		const body = readFileSync(archivePath);
		const s3 = new S3Client({ region: options.region });
		await s3.send(
			new PutObjectCommand({
				Bucket: options.bucket,
				Key: "tools/telos.tgz",
				Body: body,
				ContentType: "application/gzip",
			}),
		);
		const url = `s3://${options.bucket}/tools/telos.tgz`;
		options.log(
			`uploaded ${url} (${(body.byteLength / 1024 / 1024).toFixed(2)} MiB, ${entries.length} files)`,
		);
		return url;
	} finally {
		rmSync(archivePath, { force: true });
	}
}

async function main() {
	const stage = parseFlag("env") ?? "dev";
	const isDev = stage === "dev";
	const region =
		parseFlag("region") ??
		(isDev
			? (process.env.TELOS_DEV_REGION ?? "us-east-2")
			: (process.env.TELOS_CONSOLE_REGION ?? "us-east-1"));
	const account =
		parseFlag("account") ??
		(isDev
			? (process.env.TELOS_DEV_ACCOUNT ?? "578209355937")
			: (process.env.TELOS_HOST_ACCOUNT_ID ?? ""));
	if (!account) {
		throw new Error(
			"AWS account id is required (--account or TELOS_HOST_ACCOUNT_ID).",
		);
	}
	const profile =
		parseFlag("profile") ??
		(isDev
			? (process.env.TELOS_DEV_PROFILE ?? "purposa-sandbox")
			: process.env.AWS_PROFILE);
	const bucket =
		parseFlag("bucket") ??
		(isDev
			? (process.env.TELOS_DEV_BUCKET ?? `telos-${account}-${region}`)
			: (process.env.TELOS_MANAGED_STATE_BUCKET ??
				`telos-${account}-${region}`));
	const vaultKmsKeyId =
		parseFlag("kms-alias") ??
		process.env.TELOS_VAULT_KMS_KEY_ID ??
		(isDev ? "alias/telos" : "alias/telos-vault");
	const neonRegion =
		parseFlag("neon-region") ??
		process.env.TELOS_NEON_REGION ??
		`aws-${region}`;

	if (profile) process.env.AWS_PROFILE = profile;
	process.env.AWS_REGION = region;

	const host = awsHost({
		account,
		region,
		bucket,
		kmsAlias: isDev ? "alias/telos" : vaultKmsKeyId,
		...(profile ? { profile } : {}),
	});

	const log = (message: string) => console.log(`  ${message}`);
	const project = "console";

	console.log(
		`Deploying Telos Console to stage "${stage}" (${account} / ${region})`,
	);

	// 0. Ensure Telos-managed state role and upload tools tarball for CodeBuild resource jobs.
	const managedStateRoleArn =
		process.env.TELOS_MANAGED_STATE_ROLE_ARN ??
		(await ensureManagedStateRole({
			account,
			region,
			bucket,
			kmsAlias: vaultKmsKeyId,
			log,
		}));
	const toolsSourceUrl = hasFlag("skip-tools")
		? process.env.TELOS_TOOLS_SOURCE_URL
		: (process.env.TELOS_TOOLS_SOURCE_URL ??
			(await uploadToolsTarball({ region, bucket, log })));

	// 1. Ensure ConsoleSessionKey exists for this stage.
	const existingSessionKey = await host.secrets.get(
		project,
		stage,
		"ConsoleSessionKey",
	);
	if (!existingSessionKey) {
		const generated = randomBytes(32).toString("hex");
		await host.secrets.set(project, stage, "ConsoleSessionKey", generated);
		log("generated and stored ConsoleSessionKey secret");
	} else {
		log("using existing ConsoleSessionKey secret");
	}

	// 2. Store NeonApiKey when provided via --neon-key-file or NEON_API_KEY.
	const neonKeyFile = parseFlag("neon-key-file");
	const neonApiKey = neonKeyFile
		? readFileSync(neonKeyFile, "utf8").trim()
		: process.env.NEON_API_KEY?.trim();
	if (neonApiKey) {
		await host.secrets.set(project, stage, "NeonApiKey", neonApiKey);
		log("stored NeonApiKey secret");
	}

	// 3. Provision Neon database resource `Console` if not already ready.
	const existingDb = await host.records.getResource(
		project,
		stage,
		"database",
		"Console",
	);
	if (existingDb?.status === "ready") {
		log("database Console is already ready on Neon");
	} else {
		const effectiveKey =
			neonApiKey ?? (await host.secrets.get(project, stage, "NeonApiKey"));
		if (!effectiveKey) {
			throw new Error(
				"NeonApiKey is not set for this stage. Pass --neon-key-file <path> or set NEON_API_KEY.",
			);
		}
		const orgId =
			parseFlag("neon-org-id") ??
			process.env.NEON_ORG_ID ??
			(await detectNeonOrgId(effectiveKey));
		if (orgId) log(`using Neon organization ${orgId}`);
		const neonOptions = {
			region: neonRegion,
			...(orgId ? { orgId } : {}),
		};
		console.log(`Provisioning database "Console" on Neon (${neonRegion})...`);
		const instance = await provisionResource({
			root,
			host,
			project,
			target: { kind: "environment", name: stage },
			kind: "database",
			name: "Console",
			spec: { neon: neonOptions },
			provider: neon(neonOptions),
			readSecret: readStageSecret,
			claim: newClaim("cli"),
			takeOver: cliTakeOver(true),
			log,
		});
		console.log(`Database Console is ${instance.status} in ${stage}`);
	}

	// 4. Build application and web SPA unless --no-build.
	if (!hasFlag("no-build")) {
		console.log("Building console runtime and web app...");
		const built = spawnSync("bun", ["telos", "build"], {
			cwd: root,
			stdio: "inherit",
		});
		if (built.status !== 0) {
			throw new Error(`telos build exited with status ${built.status}`);
		}
	}

	const { manifest } = generate(root);
	const catalog = buildCatalog(root, manifest);
	const buildDir = join(root, ".telos", "build");
	const build = JSON.parse(
		readFileSync(join(buildDir, "manifest.json"), "utf8"),
	) as BuildManifest;

	// 5. Determine publicUrl from explicit env/flag or prior receipt.
	const priorReceipt = await host.records.getReceipt(project, stage);
	let publicUrl =
		parseFlag("public-url") ??
		process.env.TELOS_PUBLIC_URL ??
		priorReceipt?.webApps[0]?.url;

	const makeConfig = (url: string | undefined): TelosConfig => ({
		host,
		environments: {
			[stage]: {
				provider: hostedConsoleAws({
					region,
					...(profile ? { profile } : {}),
					...(url ? { publicUrl: url } : {}),
					managedStateBucket: bucket,
					managedStateRoleArn,
					vaultKmsKeyId,
					assetsBucket: process.env.TELOS_ASSETS_BUCKET ?? bucket,
					hostAccountId: account,
					allowCloudfrontOrigins: isDev,
					...(toolsSourceUrl ? { toolsSourceUrl } : {}),
				}),
			},
		},
	});

	console.log(
		`Deploying Lambda, S3, CloudFront, EventBridge, and migrating Neon...`,
	);
	let receipt = await deployStage({
		root,
		stage,
		catalog,
		build,
		buildDirectory: buildDir,
		config: makeConfig(publicUrl),
		log,
	});

	// 6. On first deploy when CloudFront minted a new URL, sync TELOS_PUBLIC_URL onto Lambda.
	const deployedWebUrl = receipt.webApps[0]?.url;
	if (!publicUrl && deployedWebUrl) {
		publicUrl = deployedWebUrl;
		console.log(`Syncing TELOS_PUBLIC_URL=${publicUrl} onto Lambda...`);
		receipt = await deployStage({
			root,
			stage,
			catalog,
			build,
			buildDirectory: buildDir,
			config: makeConfig(publicUrl),
			log,
		});
	}

	console.log(`\nDeployed console to "${stage}"!`);
	for (const runtime of receipt.runtimes) {
		console.log(`  API (Lambda):    ${runtime.url ?? "(none)"}`);
	}
	for (const app of receipt.webApps) {
		console.log(`  Web (CloudFront): ${app.url ?? "(none)"}`);
	}
}

await main();
