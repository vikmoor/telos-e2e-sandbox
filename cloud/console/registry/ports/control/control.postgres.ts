import { createHash, randomBytes } from "node:crypto";
import { and, eq, lte, or } from "drizzle-orm";
import { clock } from "telos/clock";
import type { Target } from "telos/platform";
import { consoleDb } from "~registry/database/console.database.ts";
import {
	awsAnnouncements,
	githubInstallations,
	organization,
	runnerTokens,
	workspaceLeases,
	workspaceSettings,
} from "~registry/database/schema/index.ts";
import type {
	AwsAnnouncementBinding,
	ControlStore,
	ExecutorKind,
	GitHubInstallationBinding,
	RunnerJobKind,
	RunnerTokenRecord,
	StateBackendMode,
	WorkspaceInfraSettings,
} from "./control.port.ts";

function sha256(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function nowIso(): string {
	try {
		return clock.iso();
	} catch {
		return new Date().toISOString();
	}
}

function nowMs(): number {
	try {
		return clock.timestamp();
	} catch {
		return Date.now();
	}
}

export function postgresControlStore(): ControlStore {
	return {
		async getWorkspaceSettings(workspaceId): Promise<WorkspaceInfraSettings> {
			const [row] = await consoleDb
				.select()
				.from(workspaceSettings)
				.where(eq(workspaceSettings.workspaceId, workspaceId))
				.limit(1);
			if (row) {
				return {
					workspaceId: row.workspaceId,
					stateBackend: row.stateBackend as StateBackendMode,
					awsHostConnectionId: row.awsHostConnectionId ?? null,
					executorKind: row.executorKind as ExecutorKind,
					createdAt: row.createdAt,
					updatedAt: row.updatedAt,
				};
			}
			const now = nowIso();
			return {
				workspaceId,
				stateBackend: "telos_managed",
				awsHostConnectionId: null,
				executorKind: "aws_codebuild",
				createdAt: now,
				updatedAt: now,
			};
		},

		async upsertWorkspaceSettings(
			workspaceId,
			patch,
		): Promise<WorkspaceInfraSettings> {
			const current = await this.getWorkspaceSettings(workspaceId);
			const now = nowIso();
			const next: WorkspaceInfraSettings = {
				workspaceId,
				stateBackend: patch.stateBackend ?? current.stateBackend,
				awsHostConnectionId:
					patch.awsHostConnectionId !== undefined
						? patch.awsHostConnectionId
						: current.awsHostConnectionId,
				executorKind: patch.executorKind ?? current.executorKind,
				createdAt: current.createdAt,
				updatedAt: now,
			};
			await consoleDb
				.insert(workspaceSettings)
				.values({
					workspaceId: next.workspaceId,
					stateBackend: next.stateBackend,
					awsHostConnectionId: next.awsHostConnectionId,
					executorKind: next.executorKind,
					createdAt: next.createdAt,
					updatedAt: next.updatedAt,
				})
				.onConflictDoUpdate({
					target: workspaceSettings.workspaceId,
					set: {
						stateBackend: next.stateBackend,
						awsHostConnectionId: next.awsHostConnectionId,
						executorKind: next.executorKind,
						updatedAt: next.updatedAt,
					},
				});
			return next;
		},

		async bindGitHubInstallation(binding): Promise<GitHubInstallationBinding> {
			const installedAt = nowIso();
			// Remove any previous installation bound to this workspace so each workspace has one active installation.
			await consoleDb
				.delete(githubInstallations)
				.where(eq(githubInstallations.workspaceId, binding.workspaceId));
			await consoleDb
				.insert(githubInstallations)
				.values({
					installationId: binding.installationId,
					workspaceId: binding.workspaceId,
					accountLogin: binding.accountLogin,
					installedByUserId: binding.installedByUserId,
					installedAt,
				})
				.onConflictDoUpdate({
					target: githubInstallations.installationId,
					set: {
						workspaceId: binding.workspaceId,
						accountLogin: binding.accountLogin,
						installedByUserId: binding.installedByUserId,
						installedAt,
					},
				});
			return { ...binding, installedAt };
		},

		async findWorkspaceByGitHubInstallation(installationId) {
			const [row] = await consoleDb
				.select()
				.from(githubInstallations)
				.where(eq(githubInstallations.installationId, installationId))
				.limit(1);
			if (!row) return undefined;
			return {
				installationId: row.installationId,
				workspaceId: row.workspaceId,
				accountLogin: row.accountLogin,
				installedByUserId: row.installedByUserId ?? null,
				installedAt: row.installedAt,
			};
		},

		async getGitHubInstallationForWorkspace(workspaceId) {
			const [row] = await consoleDb
				.select()
				.from(githubInstallations)
				.where(eq(githubInstallations.workspaceId, workspaceId))
				.limit(1);
			if (!row) return undefined;
			return {
				installationId: row.installationId,
				workspaceId: row.workspaceId,
				accountLogin: row.accountLogin,
				installedByUserId: row.installedByUserId ?? null,
				installedAt: row.installedAt,
			};
		},

		async unbindGitHubInstallationForWorkspace(workspaceId) {
			await consoleDb
				.delete(githubInstallations)
				.where(eq(githubInstallations.workspaceId, workspaceId));
		},

		async registerAwsAnnouncement(externalId, workspaceId, connectionName) {
			const externalIdHash = sha256(externalId);
			await consoleDb
				.insert(awsAnnouncements)
				.values({
					externalIdHash,
					workspaceId,
					connectionName,
					createdAt: nowIso(),
				})
				.onConflictDoUpdate({
					target: awsAnnouncements.externalIdHash,
					set: { workspaceId, connectionName },
				});
		},

		async lookupAwsAnnouncement(
			externalId,
		): Promise<AwsAnnouncementBinding | undefined> {
			const [row] = await consoleDb
				.select()
				.from(awsAnnouncements)
				.where(eq(awsAnnouncements.externalIdHash, sha256(externalId)))
				.limit(1);
			return row
				? {
						externalIdHash: row.externalIdHash,
						workspaceId: row.workspaceId,
						connectionName: row.connectionName,
						createdAt: row.createdAt,
					}
				: undefined;
		},

		async deleteAwsAnnouncement(externalId) {
			await consoleDb
				.delete(awsAnnouncements)
				.where(eq(awsAnnouncements.externalIdHash, sha256(externalId)));
		},

		async issueRunnerToken(input) {
			const token = `tjr_${randomBytes(32).toString("hex")}`;
			const ttlMs = (input.ttlSeconds ?? 3600) * 1000;
			const createdAt = nowIso();
			const expiresAt = new Date(nowMs() + ttlMs).toISOString();
			await consoleDb.insert(runnerTokens).values({
				tokenHash: sha256(token),
				workspaceId: input.workspaceId,
				project: input.project,
				jobKind: input.jobKind,
				jobId: input.jobId,
				targetJson: input.target ?? null,
				expiresAt,
				revokedAt: null,
				createdAt,
			});
			return { token, expiresAt };
		},

		async verifyRunnerToken(token): Promise<RunnerTokenRecord | undefined> {
			if (!token) return undefined;
			const [row] = await consoleDb
				.select()
				.from(runnerTokens)
				.where(eq(runnerTokens.tokenHash, sha256(token)))
				.limit(1);
			if (!row) return undefined;
			if (row.revokedAt) return undefined;
			if (Date.parse(row.expiresAt) <= nowMs()) return undefined;
			return {
				tokenHash: row.tokenHash,
				workspaceId: row.workspaceId,
				project: row.project,
				jobKind: row.jobKind as RunnerJobKind,
				jobId: row.jobId,
				...(row.targetJson ? { target: row.targetJson as Target } : {}),
				expiresAt: row.expiresAt,
				revokedAt: row.revokedAt,
				createdAt: row.createdAt,
			};
		},

		async revokeRunnerTokensForJob(workspaceId, jobId) {
			await consoleDb
				.update(runnerTokens)
				.set({ revokedAt: nowIso() })
				.where(
					and(
						eq(runnerTokens.workspaceId, workspaceId),
						eq(runnerTokens.jobId, jobId),
					),
				);
		},

		async acquireWorkspaceLease(workspaceId, owner, until, currentMs) {
			// Ensure a row exists first.
			await consoleDb
				.insert(workspaceLeases)
				.values({
					workspaceId,
					owner,
					until,
					dirty: false,
				})
				.onConflictDoNothing();
			// If we just inserted it, our owner matches; otherwise atomically claim only if expired.
			const claimed = await consoleDb
				.update(workspaceLeases)
				.set({ owner, until, dirty: false })
				.where(
					and(
						eq(workspaceLeases.workspaceId, workspaceId),
						or(
							eq(workspaceLeases.owner, owner),
							lte(workspaceLeases.until, currentMs),
						),
					),
				)
				.returning({ workspaceId: workspaceLeases.workspaceId });
			return claimed.length > 0;
		},

		async releaseWorkspaceLease(workspaceId, owner) {
			await consoleDb
				.update(workspaceLeases)
				.set({ until: 0, lastReconciledAt: nowIso() })
				.where(
					and(
						eq(workspaceLeases.workspaceId, workspaceId),
						eq(workspaceLeases.owner, owner),
					),
				);
		},

		async markWorkspaceDirty(workspaceId) {
			await consoleDb
				.insert(workspaceLeases)
				.values({
					workspaceId,
					owner: "",
					until: 0,
					dirty: true,
				})
				.onConflictDoUpdate({
					target: workspaceLeases.workspaceId,
					set: { dirty: true },
				});
		},

		async listWorkspacesToReconcile() {
			const [orgs, settings, leases] = await Promise.all([
				consoleDb.select({ id: organization.id }).from(organization),
				consoleDb
					.select({ id: workspaceSettings.workspaceId })
					.from(workspaceSettings),
				consoleDb
					.select({ id: workspaceLeases.workspaceId })
					.from(workspaceLeases),
			]);
			return [
				...new Set([
					...orgs.map((o) => o.id),
					...settings.map((s) => s.id),
					...leases.map((l) => l.id),
				]),
			].sort();
		},
	};
}
