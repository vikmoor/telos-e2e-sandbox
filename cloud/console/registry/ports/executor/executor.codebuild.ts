import { stripVTControlCharacters } from "node:util";
import {
	CloudWatchLogsClient,
	GetLogEventsCommand,
} from "@aws-sdk/client-cloudwatch-logs";
import {
	BatchGetBuildsCommand,
	BatchGetProjectsCommand,
	CodeBuildClient,
	CreateProjectCommand,
	ListBuildsForProjectCommand,
	StartBuildCommand,
	UpdateProjectCommand,
} from "@aws-sdk/client-codebuild";
import {
	CreateRoleCommand,
	GetRoleCommand,
	IAMClient,
	PutRolePolicyCommand,
} from "@aws-sdk/client-iam";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { assumeRoleCredentials } from "@telos/provider-aws/clients";
import { deployRolePolicy } from "@telos/provider-aws/github";
import { RESOURCE_JOB_ENV } from "telos/platform";
import { currentWorkspaceId } from "~registry/access/workspace-context.ts";
import { connections } from "~registry/features/connections/store.ts";
import {
	controlStore,
	type RunnerJobKind,
} from "~registry/ports/control/control.port.ts";
import type {
	BuildState,
	Executor,
	FindInput,
	Search,
	StartInput,
	StartOutcome,
} from "./executor.port.ts";

/** How far CodeBuild's clock and the console's may disagree when a build's start time is compared with a job's. */
const CLOCK_SKEW_MS = 5 * 60_000;
/** How long after asking for a build its absence from the listing is not taken to mean anything. */
const LISTING_SETTLE_MS = 60_000;
/** How many pages of builds (100 each) a search reads before it gives up saying anything. */
const SEARCH_PAGES = 20;

type ResolvedTarget = {
	readonly workspaceId: string;
	readonly account: string;
	readonly region: string;
	readonly bucket?: string;
	readonly kmsAlias?: string;
	readonly codebuild: CodeBuildClient;
	readonly logsClient: CloudWatchLogsClient;
	readonly iam: IAMClient;
};

/** Default versioned Telos CLI source tarball for resource jobs that belong to no repository. */
export const TOOLS_KEY = "tools/telos.tgz";

/** What every job runs: fetch the tarball, install, run the CLI from the app directory with the runner's own credentials. */
export const BUILDSPEC = `version: 0.2
env:
  variables:
    TELOS_AWS_PROFILE: ambient
phases:
  install:
    runtime-versions:
      nodejs: 22
    commands:
      - mkdir -p /tmp/src
      - case "$TELOS_SOURCE_URL" in s3://*) aws s3 cp "$TELOS_SOURCE_URL" /tmp/src.tgz ;; *) curl -fsSL "$TELOS_SOURCE_URL" -o /tmp/src.tgz ;; esac
      - tar -xzf /tmp/src.tgz --strip-components=1 -C /tmp/src
      - curl -fsSL https://bun.sh/install | bash
      - export PATH="$HOME/.bun/bin:$PATH"
      - cd /tmp/src && bun install --frozen-lockfile
      - cd "/tmp/src/$TELOS_APP_DIR"
  pre_build:
    commands:
      - cd "/tmp/src/$TELOS_APP_DIR"
      - if [ "\${TELOS_COMMAND%% *}" = "deploy" ]; then bun telos test; fi
  build:
    commands:
      - cd "/tmp/src/$TELOS_APP_DIR"
      - bun telos $TELOS_COMMAND
`;

/**
 * The same job in the light environment, which starts in seconds: no
 * machine image to fetch, only /tmp to write to, and at most 15 minutes.
 * Everything a tool keeps under a home directory goes under /tmp.
 */
export const LIGHT_BUILDSPEC = `version: 0.2
env:
  variables:
    TELOS_AWS_PROFILE: ambient
    HOME: /tmp/home
    PULUMI_HOME: /tmp/home/.pulumi
phases:
  build:
    commands:
      - mkdir -p /tmp/src /tmp/home
      - case "$TELOS_SOURCE_URL" in s3://*) aws s3 cp "$TELOS_SOURCE_URL" /tmp/src.tgz --only-show-errors ;; *) curl -fsSL "$TELOS_SOURCE_URL" -o /tmp/src.tgz ;; esac
      - tar -xzf /tmp/src.tgz --strip-components=1 -C /tmp/src
      - curl -fsSL https://bun.sh/install | bash
      - export PATH="$HOME/.bun/bin:$PATH"
      - cd /tmp/src && bun install --frozen-lockfile
      - cd "/tmp/src/$TELOS_APP_DIR" && bun telos $TELOS_COMMAND
`;

const isMissing = (error: unknown) =>
	typeof (error as { name?: string })?.name === "string" &&
	/NoSuchEntity|ResourceNotFound/u.test((error as { name: string }).name);

export function refusalOf(
	error: unknown,
	sent: boolean,
): StartOutcome | undefined {
	const service = error as {
		readonly name?: string;
		readonly message?: string;
		readonly $metadata?: {
			readonly httpStatusCode?: number;
			readonly attempts?: number;
		};
	};
	const status = service?.$metadata?.httpStatusCode;
	if (status === undefined || status < 400 || status >= 500) return undefined;
	if (sent) {
		if ((service.$metadata?.attempts ?? 1) > 1) return undefined;
		if (/idempoten/iu.test(`${service.name ?? ""} ${service.message ?? ""}`))
			return undefined;
	}
	return {
		status: "refused",
		httpStatus: status,
		reason: service.message ?? String(error),
	};
}

/**
 * Cross-account AWS CodeBuild executor.
 * Resolves the active workspace's linked AWS Host connection (assuming its IAM
 * role via STS with ExternalId), ensures `telos-executor-<project>` inside the
 * customer's AWS account, and dispatches builds with a short-lived job-scoped
 * `TELOS_JOB_TOKEN` pointing back at `TELOS_API_URL`.
 */
export class CodeBuildExecutor implements Executor {
	private readonly ready = new Map<string, Promise<string>>();

	private async resolveTarget(): Promise<ResolvedTarget> {
		const workspaceId = currentWorkspaceId();
		const wsSettings = await controlStore.getWorkspaceSettings(workspaceId);

		// Prefer the workspace's configured AWS host connection, else first verified AWS connection.
		const all = await connections.list();
		const awsConns = all.filter(
			(c) =>
				c.status === "verified" &&
				c.provider === "aws" &&
				c.credential.roleArn &&
				c.credential.accountId,
		);
		const chosen =
			(wsSettings.awsHostConnectionId
				? awsConns.find((c) => c.id === wsSettings.awsHostConnectionId)
				: undefined) ?? awsConns[0];

		if (chosen && chosen.status === "verified" && chosen.provider === "aws") {
			const { region, roleArn, externalId, accountId } = chosen.credential;
			if (!roleArn || !accountId) {
				throw new Error(
					`AWS connection "${chosen.id}" is missing a verified role ARN or account ID.`,
				);
			}
			const credentials = assumeRoleCredentials(region, {
				roleArn,
				externalId,
				sessionName: `telos-exec-${workspaceId.slice(0, 24)}`,
			});
			const byoState = wsSettings.stateBackend === "aws_s3";
			return {
				workspaceId,
				account: accountId,
				region,
				...(byoState
					? {
							bucket: `telos-${accountId}-${region}`,
							kmsAlias: "alias/telos",
						}
					: {}),
				codebuild: new CodeBuildClient({ region, credentials }),
				logsClient: new CloudWatchLogsClient({ region, credentials }),
				iam: new IAMClient({ region, credentials }),
			};
		}

		throw new Error(
			"Connect a verified AWS account with Workspace Host enabled to run CodeBuild jobs in this workspace.",
		);
	}

	private buildProject(
		target: ResolvedTarget,
		project: string,
		light: boolean,
	): Promise<string> {
		const key = `${target.workspaceId}:${target.account}:${target.region}:${project}:${light ? "light" : "std"}`;
		let pending = this.ready.get(key);
		if (!pending) {
			pending = this.ensure(target, project, light);
			this.ready.set(key, pending);
			pending.catch(() => this.ready.delete(key));
		}
		return pending;
	}

	private async ensure(
		target: ResolvedTarget,
		project: string,
		light: boolean,
	): Promise<string> {
		const name = `telos-executor-${project}${light ? "-light" : ""}`;
		const roleName = `telos-executor-${project}`;
		let roleArn: string;
		let fresh = false;
		try {
			const role = await target.iam.send(
				new GetRoleCommand({ RoleName: roleName }),
			);
			roleArn = role.Role?.Arn ?? "";
		} catch (error) {
			if (!isMissing(error)) throw error;
			const created = await target.iam.send(
				new CreateRoleCommand({
					RoleName: roleName,
					Description: `telos console executor for ${project}`,
					AssumeRolePolicyDocument: JSON.stringify({
						Version: "2012-10-17",
						Statement: [
							{
								Effect: "Allow",
								Principal: { Service: "codebuild.amazonaws.com" },
								Action: "sts:AssumeRole",
							},
						],
					}),
				}),
			);
			roleArn = created.Role?.Arn ?? "";
			fresh = true;
		}
		await target.iam.send(
			new PutRolePolicyCommand({
				RoleName: roleName,
				PolicyName: "telos-executor",
				PolicyDocument: JSON.stringify(
					deployRolePolicy({
						account: target.account,
						region: target.region,
						application: project,
						...(target.bucket ? { bucket: target.bucket } : {}),
						...(target.kmsAlias ? { kmsAlias: target.kmsAlias } : {}),
						rds: true,
						route53: true,
					}),
				),
			}),
		);
		await target.iam.send(
			new PutRolePolicyCommand({
				RoleName: roleName,
				PolicyName: "telos-executor-links",
				PolicyDocument: JSON.stringify({
					Version: "2012-10-17",
					Statement: [
						{
							Sid: "LinkedAccounts",
							Effect: "Allow",
							Action: "sts:AssumeRole",
							Resource: "arn:aws:iam::*:role/telos-link-*",
						},
					],
				}),
			}),
		);
		if (fresh) await new Promise((resolve) => setTimeout(resolve, 20_000));
		const definition = {
			name,
			description: `telos console jobs for ${project}`,
			serviceRole: roleArn,
			source: {
				type: "NO_SOURCE" as const,
				buildspec: light ? LIGHT_BUILDSPEC : BUILDSPEC,
			},
			artifacts: { type: "NO_ARTIFACTS" as const },
			environment: light
				? {
						type: "LINUX_LAMBDA_CONTAINER" as const,
						computeType: "BUILD_LAMBDA_4GB" as const,
						image: "aws/codebuild/amazonlinux-x86_64-lambda-standard:nodejs22",
						environmentVariables: [],
					}
				: {
						type: "LINUX_CONTAINER" as const,
						computeType: "BUILD_GENERAL1_SMALL" as const,
						image: "aws/codebuild/standard:7.0",
						environmentVariables: [],
					},
			...(light ? {} : { timeoutInMinutes: 40 }),
			logsConfig: {
				cloudWatchLogs: {
					status: "ENABLED" as const,
					groupName: `/telos/executor/${project}`,
				},
			},
		};
		const existing = await target.codebuild.send(
			new BatchGetProjectsCommand({ names: [name] }),
		);
		if (existing.projects?.length)
			await target.codebuild.send(new UpdateProjectCommand(definition));
		else await target.codebuild.send(new CreateProjectCommand(definition));
		return name;
	}

	async start(input: StartInput): Promise<StartOutcome> {
		let sent = false;
		try {
			return await this.startBuild(input, () => {
				sent = true;
			});
		} catch (error) {
			const refused = refusalOf(error, sent);
			if (refused) return refused;
			throw error;
		}
	}

	private async startBuild(
		input: StartInput,
		sending: () => void,
	): Promise<StartOutcome> {
		const target = await this.resolveTarget();
		const buildProject = await this.buildProject(
			target,
			input.project,
			input.light === true,
		);
		const recent = await target.codebuild.send(
			new ListBuildsForProjectCommand({
				projectName: buildProject,
				sortOrder: "DESCENDING",
			}),
		);
		if (recent.ids?.length) {
			const builds = await target.codebuild.send(
				new BatchGetBuildsCommand({ ids: recent.ids.slice(0, 100) }),
			);
			const existing = builds.builds?.find((b) =>
				b.environment?.environmentVariables?.some(
					(v) => v.name === "TELOS_JOB" && v.value === input.job,
				),
			);
			if (existing?.id)
				return {
					status: "started",
					build: {
						buildId: existing.id,
						...(existing.logs?.deepLink
							? { logsUrl: existing.logs.deepLink }
							: {}),
					},
				};
		}

		const jobKind: RunnerJobKind = input.resourceJob
			? "resource"
			: input.snapshot && "target" in input.snapshot && input.snapshot.target
				? "deploy"
				: "inspection";
		const { token } = await controlStore.issueRunnerToken({
			workspaceId: target.workspaceId,
			project: input.project,
			jobKind,
			jobId: input.job,
			...(input.resourceJob
				? { target: input.resourceJob.owner }
				: input.snapshot && "target" in input.snapshot && input.snapshot.target
					? { target: input.snapshot.target as never }
					: {}),
			ttlSeconds: 3600,
		});
		const apiUrl = `${(process.env.TELOS_PUBLIC_URL ?? "http://localhost:3000").replace(/\/$/u, "")}/api`;
		const sourceUrl = await this.resolveSourceUrl(input.sourceUrl);

		sending();
		const build = await target.codebuild.send(
			new StartBuildCommand({
				projectName: buildProject,
				idempotencyToken: input.job,
				environmentVariablesOverride: [
					{ name: "TELOS_SOURCE_URL", value: sourceUrl },
					{ name: "TELOS_APP_DIR", value: input.directory },
					{ name: "TELOS_COMMAND", value: input.command },
					{ name: "TELOS_JOB", value: input.job },
					{ name: "TELOS_API_URL", value: apiUrl },
					{ name: "TELOS_JOB_TOKEN", value: token },
					...(input.resourceJob
						? [
								{
									name: RESOURCE_JOB_ENV,
									value: JSON.stringify(input.resourceJob),
								},
							]
						: []),
					...(input.snapshot
						? [
								{
									name: "TELOS_CONSOLE_SNAPSHOT",
									value: JSON.stringify(input.snapshot),
								},
							]
						: []),
				],
			}),
		);
		const id = build.build?.id;
		if (!id) throw new Error("CodeBuild started no build");
		const logs = build.build?.logs?.deepLink;
		return {
			status: "started",
			build: { buildId: id, ...(logs ? { logsUrl: logs } : {}) },
		};
	}

	async find(input: FindInput): Promise<Search> {
		if (Date.now() - Date.parse(input.requestedAt) < LISTING_SETTLE_MS)
			return {
				status: "unknown",
				reason: "the build was asked for moments ago; looking again shortly",
			};
		const target = await this.resolveTarget();
		const since = Date.parse(input.since) - CLOCK_SKEW_MS;
		for (const light of [false, true]) {
			const projectName = `telos-executor-${input.project}${light ? "-light" : ""}`;
			let nextToken: string | undefined;
			let covered = false;
			for (let page = 0; page < SEARCH_PAGES && !covered; page++) {
				let listed: {
					readonly ids?: string[] | undefined;
					readonly nextToken?: string | undefined;
				};
				try {
					listed = await target.codebuild.send(
						new ListBuildsForProjectCommand({
							projectName,
							sortOrder: "DESCENDING",
							...(nextToken ? { nextToken } : {}),
						}),
					);
				} catch (error) {
					if (isMissing(error)) {
						covered = true;
						break;
					}
					throw error;
				}
				const ids = listed.ids ?? [];
				if (ids.length) {
					const builds =
						(
							await target.codebuild.send(
								new BatchGetBuildsCommand({ ids: ids.slice(0, 100) }),
							)
						).builds ?? [];
					if (builds.length < ids.length)
						return {
							status: "unknown",
							reason: `CodeBuild described ${builds.length} of ${ids.length} listed builds`,
						};
					const existing = builds.find((b) =>
						b.environment?.environmentVariables?.some(
							(v) => v.name === "TELOS_JOB" && v.value === input.job,
						),
					);
					if (existing?.id)
						return {
							status: "found",
							build: {
								buildId: existing.id,
								...(existing.logs?.deepLink
									? { logsUrl: existing.logs.deepLink }
									: {}),
							},
						};
					if (builds.some((b) => b.startTime && b.startTime.getTime() < since))
						covered = true;
				}
				nextToken = listed.nextToken;
				if (!nextToken) covered = true;
			}
			if (!covered)
				return {
					status: "unknown",
					reason: `more than ${SEARCH_PAGES * 100} builds of ${projectName} since the job began`,
				};
		}
		return { status: "absent" };
	}

	/**
	 * If a job's source tarball lives in the control plane's own S3 assets bucket,
	 * presign it into a short-lived HTTPS URL so cross-account CodeBuild runners
	 * can fetch it with `curl` without needing cross-account S3 read policies.
	 */
	private async resolveSourceUrl(url: string): Promise<string> {
		if (!url.startsWith("s3://")) return url;
		const rest = url.slice("s3://".length);
		const slash = rest.indexOf("/");
		if (slash <= 0) return url;
		const bucket = rest.slice(0, slash);
		const key = rest.slice(slash + 1);
		const controlBucket =
			process.env.TELOS_ASSETS_BUCKET ?? process.env.TELOS_MANAGED_STATE_BUCKET;
		if (!controlBucket || bucket !== controlBucket) return url;
		const region =
			process.env.TELOS_MANAGED_STATE_REGION ??
			process.env.AWS_REGION ??
			"us-east-1";
		const s3 = new S3Client({ region });
		return getSignedUrl(
			s3 as unknown as Parameters<typeof getSignedUrl>[0],
			new GetObjectCommand({ Bucket: bucket, Key: key }),
			{ expiresIn: 3600 },
		);
	}

	toolsSource() {
		return {
			sourceUrl:
				process.env.TELOS_TOOLS_SOURCE_URL ??
				"https://releases.telos.dev/telos-latest.tgz",
			directory: "cloud/console",
		};
	}

	async status(buildId: string): Promise<BuildState> {
		const target = await this.resolveTarget();
		const result = await target.codebuild.send(
			new BatchGetBuildsCommand({ ids: [buildId] }),
		);
		const build = result.builds?.[0];
		if (!build) return { status: "failed", error: "build not found" };
		switch (build.buildStatus) {
			case "SUCCEEDED":
				return { status: "succeeded" };
			case "IN_PROGRESS":
			case undefined:
				return {
					status: "running",
					...(build.currentPhase ? { phase: build.currentPhase } : {}),
				};
			default: {
				const tail = (await this.logs(buildId, 80).catch(() => []))
					.map(stripVTControlCharacters)
					.filter((line) => line && !line.startsWith("[Container]"))
					.slice(-4);
				const phase = build.phases?.find(
					(p) => p.phaseStatus && p.phaseStatus !== "SUCCEEDED",
				)?.contexts?.[0]?.message;
				const detail = tail.length ? tail.join(" | ") : (phase ?? "");
				return {
					status: "failed",
					error: `${build.buildStatus}${detail ? `: ${detail.slice(0, 600)}` : ""}`,
				};
			}
		}
	}

	async logs(buildId: string, limit = 200): Promise<readonly string[]> {
		const target = await this.resolveTarget();
		const result = await target.codebuild.send(
			new BatchGetBuildsCommand({ ids: [buildId] }),
		);
		const logs = result.builds?.[0]?.logs;
		if (!logs?.groupName || !logs.streamName) return [];
		const events = await target.logsClient.send(
			new GetLogEventsCommand({
				logGroupName: logs.groupName,
				logStreamName: logs.streamName,
				limit,
				startFromHead: false,
			}),
		);
		return (events.events ?? []).map((event) =>
			(event.message ?? "").trimEnd(),
		);
	}
}
