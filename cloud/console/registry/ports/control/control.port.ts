import type { Target } from "telos/platform";
import { port } from "telos/port";

export type StateBackendMode = "telos_managed" | "aws_s3";
export type ExecutorKind = "aws_codebuild";

export type WorkspaceInfraSettings = {
	readonly workspaceId: string;
	readonly stateBackend: StateBackendMode;
	readonly awsHostConnectionId: string | null;
	readonly executorKind: ExecutorKind;
	readonly createdAt: string;
	readonly updatedAt: string;
};

export type GitHubInstallationBinding = {
	readonly installationId: number;
	readonly workspaceId: string;
	readonly accountLogin: string;
	readonly installedByUserId: string | null;
	readonly installedAt: string;
};

export type RunnerJobKind = "deploy" | "resource" | "inspection";

export type RunnerTokenRecord = {
	readonly tokenHash: string;
	readonly workspaceId: string;
	readonly project: string;
	readonly jobKind: RunnerJobKind;
	readonly jobId: string;
	readonly target?: Target;
	readonly expiresAt: string;
	readonly revokedAt: string | null;
	readonly createdAt: string;
};

export type AwsAnnouncementBinding = {
	readonly externalIdHash: string;
	readonly workspaceId: string;
	readonly connectionName: string;
	readonly createdAt: string;
};

/**
 * Multi-tenant control-plane metadata stored in Postgres outside `Host`:
 * workspace state/executor settings, official GitHub App installation mappings,
 * AWS CloudFormation announcement routing, job-scoped runner tokens, and
 * per-workspace reconciler leases.
 */
export interface ControlStore {
	getWorkspaceSettings(workspaceId: string): Promise<WorkspaceInfraSettings>;
	upsertWorkspaceSettings(
		workspaceId: string,
		patch: {
			readonly stateBackend?: StateBackendMode;
			readonly awsHostConnectionId?: string | null;
			readonly executorKind?: ExecutorKind;
		},
	): Promise<WorkspaceInfraSettings>;

	bindGitHubInstallation(
		binding: Omit<GitHubInstallationBinding, "installedAt">,
	): Promise<GitHubInstallationBinding>;
	findWorkspaceByGitHubInstallation(
		installationId: number,
	): Promise<GitHubInstallationBinding | undefined>;
	getGitHubInstallationForWorkspace(
		workspaceId: string,
	): Promise<GitHubInstallationBinding | undefined>;
	unbindGitHubInstallationForWorkspace(workspaceId: string): Promise<void>;

	registerAwsAnnouncement(
		externalId: string,
		workspaceId: string,
		connectionName: string,
	): Promise<void>;
	lookupAwsAnnouncement(
		externalId: string,
	): Promise<AwsAnnouncementBinding | undefined>;
	deleteAwsAnnouncement(externalId: string): Promise<void>;

	issueRunnerToken(input: {
		readonly workspaceId: string;
		readonly project: string;
		readonly jobKind: RunnerJobKind;
		readonly jobId: string;
		readonly target?: Target;
		readonly ttlSeconds?: number;
	}): Promise<{ readonly token: string; readonly expiresAt: string }>;
	verifyRunnerToken(token: string): Promise<RunnerTokenRecord | undefined>;
	revokeRunnerTokensForJob(workspaceId: string, jobId: string): Promise<void>;

	acquireWorkspaceLease(
		workspaceId: string,
		owner: string,
		untilMs: number,
		nowMs: number,
	): Promise<boolean>;
	releaseWorkspaceLease(workspaceId: string, owner: string): Promise<void>;
	markWorkspaceDirty(workspaceId: string): Promise<void>;
	listWorkspacesToReconcile(): Promise<readonly string[]>;
}

export const controlStore = port<ControlStore>("ControlStore", {
	default: async () =>
		(await import("./control.postgres.ts")).postgresControlStore(),
	local: async () =>
		(await import("./control.postgres.ts")).postgresControlStore(),
	test: async () =>
		(await import("./control.postgres.ts")).postgresControlStore(),
});
