import { and, desc, eq, sql } from "drizzle-orm";
import { clock } from "telos/clock";
import { isUniqueViolation } from "telos/database";
import {
	type DeploymentReceipt,
	decodeFootprint,
	decodePreviewRecord,
	decodeReceipt,
	decodeResourceInstance,
	type Host,
	instanceStage,
	type PreviewRecord,
	previewRecordFromReceipt,
	previewRecordsWithReceipts,
	type ResourceRecord,
	type StoredConfigDocument,
	samePreview,
	sameReceipt,
	sameRecord,
	targetStage,
} from "telos/platform";
import { currentWorkspaceId } from "~registry/access/workspace-context.ts";
import { consoleDb } from "~registry/database/console.database.ts";
import {
	catalogs,
	footprints,
	previews,
	projectConfigs,
	receipts,
	resources,
	secrets,
} from "~registry/database/schema/index.ts";
import { vaultPort } from "~registry/ports/vault/vault.port.ts";

function secretAad(
	workspaceId: string,
	project: string,
	stage: string,
	name: string,
): string {
	return `${workspaceId}:${project}:${stage}:${name}`;
}

function nowIso(): string {
	try {
		return clock.iso();
	} catch {
		return new Date().toISOString();
	}
}

/**
 * Multi-tenant Postgres-backed Host for the hosted Telos Console.
 * Every read and write is strictly scoped to `currentWorkspaceId()` and
 * every secret is envelope-encrypted via `vaultPort` with workspace-bound AAD.
 */
export function postgresHost(): Host {
	const readCurrentReceiptRow = async (
		workspaceId: string,
		project: string,
		stage: string,
	) => {
		const [row] = await consoleDb
			.select()
			.from(receipts)
			.where(
				and(
					eq(receipts.workspaceId, workspaceId),
					eq(receipts.project, project),
					eq(receipts.stage, stage),
					eq(receipts.isCurrent, true),
				),
			)
			.limit(1);
		return row;
	};

	const readStoredReceipts = async (
		workspaceId: string,
		project: string,
	): Promise<DeploymentReceipt[]> => {
		const rows = await consoleDb
			.select()
			.from(receipts)
			.where(
				and(
					eq(receipts.workspaceId, workspaceId),
					eq(receipts.project, project),
					eq(receipts.isCurrent, true),
				),
			);
		return rows
			.map((row) => decodeReceipt(row.receiptJson))
			.sort((a, b) => a.stage.localeCompare(b.stage));
	};

	const readPreviewState = async (
		workspaceId: string,
		project: string,
		name: string,
	): Promise<{
		readonly effective: PreviewRecord | undefined;
		readonly rowVersion?: number;
	}> => {
		const [row] = await consoleDb
			.select()
			.from(previews)
			.where(
				and(
					eq(previews.workspaceId, workspaceId),
					eq(previews.project, project),
					eq(previews.name, name),
				),
			)
			.limit(1);
		if (row) {
			return {
				effective: decodePreviewRecord(row.recordJson),
				rowVersion: row.version,
			};
		}
		const currentReceipt = await readCurrentReceiptRow(
			workspaceId,
			project,
			name,
		);
		return {
			effective: currentReceipt
				? previewRecordFromReceipt(decodeReceipt(currentReceipt.receiptJson))
				: undefined,
		};
	};

	return {
		name: "postgres",
		describe: () =>
			`Telos Control Plane Postgres (workspace ${currentWorkspaceId()})`,
		secrets: {
			async compareAndSet(project, stage, name, expected, value) {
				const workspaceId = currentWorkspaceId();
				const aad = secretAad(workspaceId, project, stage, name);
				const [existing] = await consoleDb
					.select()
					.from(secrets)
					.where(
						and(
							eq(secrets.workspaceId, workspaceId),
							eq(secrets.project, project),
							eq(secrets.stage, stage),
							eq(secrets.name, name),
						),
					)
					.limit(1);

				if (expected === undefined) {
					if (existing) return false;
					const encrypted = await vaultPort.encrypt(value, aad);
					const inserted = await consoleDb
						.insert(secrets)
						.values({
							workspaceId,
							project,
							stage,
							name,
							ciphertext: encrypted.ciphertext,
							encryptedDek: encrypted.encryptedDek,
							version: 1,
							updatedAt: nowIso(),
						})
						.onConflictDoNothing()
						.returning({ version: secrets.version });
					return inserted.length > 0;
				}

				if (!existing) return false;
				const currentPlain = await vaultPort.decrypt(
					existing.ciphertext,
					existing.encryptedDek,
					aad,
				);
				if (currentPlain !== expected) return false;
				const encrypted = await vaultPort.encrypt(value, aad);
				const updated = await consoleDb
					.update(secrets)
					.set({
						ciphertext: encrypted.ciphertext,
						encryptedDek: encrypted.encryptedDek,
						version: existing.version + 1,
						updatedAt: nowIso(),
					})
					.where(
						and(
							eq(secrets.workspaceId, workspaceId),
							eq(secrets.project, project),
							eq(secrets.stage, stage),
							eq(secrets.name, name),
							eq(secrets.version, existing.version),
						),
					)
					.returning({ version: secrets.version });
				return updated.length > 0;
			},

			async list(project, stage) {
				const workspaceId = currentWorkspaceId();
				const rows = await consoleDb
					.select({ name: secrets.name })
					.from(secrets)
					.where(
						and(
							eq(secrets.workspaceId, workspaceId),
							eq(secrets.project, project),
							eq(secrets.stage, stage),
						),
					);
				return rows.map((r) => r.name).sort();
			},

			async get(project, stage, name) {
				const workspaceId = currentWorkspaceId();
				const [row] = await consoleDb
					.select()
					.from(secrets)
					.where(
						and(
							eq(secrets.workspaceId, workspaceId),
							eq(secrets.project, project),
							eq(secrets.stage, stage),
							eq(secrets.name, name),
						),
					)
					.limit(1);
				if (!row) return undefined;
				return vaultPort.decrypt(
					row.ciphertext,
					row.encryptedDek,
					secretAad(workspaceId, project, stage, name),
				);
			},

			async set(project, stage, name, value) {
				const workspaceId = currentWorkspaceId();
				const encrypted = await vaultPort.encrypt(
					value,
					secretAad(workspaceId, project, stage, name),
				);
				const updatedAt = nowIso();
				await consoleDb
					.insert(secrets)
					.values({
						workspaceId,
						project,
						stage,
						name,
						ciphertext: encrypted.ciphertext,
						encryptedDek: encrypted.encryptedDek,
						version: 1,
						updatedAt,
					})
					.onConflictDoUpdate({
						target: [
							secrets.workspaceId,
							secrets.project,
							secrets.stage,
							secrets.name,
						],
						set: {
							ciphertext: encrypted.ciphertext,
							encryptedDek: encrypted.encryptedDek,
							version: sql`${secrets.version} + 1`,
							updatedAt,
						},
					});
			},

			async unset(project, stage, name) {
				const workspaceId = currentWorkspaceId();
				await consoleDb
					.delete(secrets)
					.where(
						and(
							eq(secrets.workspaceId, workspaceId),
							eq(secrets.project, project),
							eq(secrets.stage, stage),
							eq(secrets.name, name),
						),
					);
			},
		},

		records: {
			async putConfigIfUnchanged(project, document, expected) {
				const workspaceId = currentWorkspaceId();
				const [existing] = await consoleDb
					.select()
					.from(projectConfigs)
					.where(
						and(
							eq(projectConfigs.workspaceId, workspaceId),
							eq(projectConfigs.project, project),
						),
					)
					.limit(1);
				if (
					JSON.stringify(existing?.documentJson) !== JSON.stringify(expected)
				) {
					return false;
				}
				const updatedAt = nowIso();
				if (!existing) {
					const inserted = await consoleDb
						.insert(projectConfigs)
						.values({
							workspaceId,
							project,
							documentJson: document,
							version: 1,
							updatedAt,
						})
						.onConflictDoNothing()
						.returning({ version: projectConfigs.version });
					return inserted.length > 0;
				}
				const updated = await consoleDb
					.update(projectConfigs)
					.set({
						documentJson: document,
						version: existing.version + 1,
						updatedAt,
					})
					.where(
						and(
							eq(projectConfigs.workspaceId, workspaceId),
							eq(projectConfigs.project, project),
							eq(projectConfigs.version, existing.version),
						),
					)
					.returning({ version: projectConfigs.version });
				return updated.length > 0;
			},

			async getConfig(project) {
				const workspaceId = currentWorkspaceId();
				const [row] = await consoleDb
					.select()
					.from(projectConfigs)
					.where(
						and(
							eq(projectConfigs.workspaceId, workspaceId),
							eq(projectConfigs.project, project),
						),
					)
					.limit(1);
				return row ? (row.documentJson as StoredConfigDocument) : undefined;
			},

			async putReceiptIfUnchanged(project, receipt, expected) {
				const workspaceId = currentWorkspaceId();
				try {
					return await consoleDb.unitOfWork(async () => {
						const existing = await readCurrentReceiptRow(
							workspaceId,
							project,
							receipt.stage,
						);
						const now = existing
							? decodeReceipt(existing.receiptJson)
							: undefined;
						if (
							now && expected ? !sameReceipt(now, expected) : now !== expected
						)
							return false;
						if (existing) {
							const demoted = await consoleDb
								.update(receipts)
								.set({ isCurrent: false })
								.where(
									and(
										eq(receipts.id, existing.id),
										eq(receipts.isCurrent, true),
									),
								)
								.returning({ id: receipts.id });
							if (demoted.length === 0) return false;
						}
						await consoleDb.insert(receipts).values({
							workspaceId,
							project,
							stage: receipt.stage,
							isCurrent: true,
							runId: receipt.runId ?? null,
							deployedAt: receipt.deployedAt,
							receiptJson: receipt,
							version: (existing?.version ?? 0) + 1,
						});
						return true;
					});
				} catch (error) {
					if (isUniqueViolation(error)) return false;
					throw error;
				}
			},

			async getReceipt(project, stage) {
				const workspaceId = currentWorkspaceId();
				const row = await readCurrentReceiptRow(workspaceId, project, stage);
				return row ? decodeReceipt(row.receiptJson) : undefined;
			},

			async deleteReceiptIfUnchanged(project, expected) {
				const workspaceId = currentWorkspaceId();
				const existing = await readCurrentReceiptRow(
					workspaceId,
					project,
					expected.stage,
				);
				if (!existing) return true;
				if (!sameReceipt(decodeReceipt(existing.receiptJson), expected))
					return false;
				const updated = await consoleDb
					.update(receipts)
					.set({ isCurrent: false })
					.where(
						and(eq(receipts.id, existing.id), eq(receipts.isCurrent, true)),
					)
					.returning({ id: receipts.id });
				return updated.length > 0;
			},

			async listReceipts(project) {
				return readStoredReceipts(currentWorkspaceId(), project);
			},

			async listDeploys(project, stage) {
				const workspaceId = currentWorkspaceId();
				const rows = await consoleDb
					.select()
					.from(receipts)
					.where(
						and(
							eq(receipts.workspaceId, workspaceId),
							eq(receipts.project, project),
							eq(receipts.stage, stage),
						),
					)
					.orderBy(desc(receipts.id));
				return rows.map((row) => decodeReceipt(row.receiptJson));
			},

			async putFootprint(project, footprint) {
				const workspaceId = currentWorkspaceId();
				const stage = targetStage(footprint.target);
				const cloned = structuredClone(footprint);
				await consoleDb
					.insert(footprints)
					.values({
						workspaceId,
						project,
						stage,
						attempt: footprint.attempt,
						footprintJson: cloned,
						createdAt: nowIso(),
					})
					.onConflictDoUpdate({
						target: [
							footprints.workspaceId,
							footprints.project,
							footprints.stage,
							footprints.attempt,
						],
						set: {
							footprintJson: cloned,
						},
					});
			},

			async listFootprints(project) {
				const workspaceId = currentWorkspaceId();
				const rows = await consoleDb
					.select()
					.from(footprints)
					.where(
						and(
							eq(footprints.workspaceId, workspaceId),
							eq(footprints.project, project),
						),
					);
				return rows.map((row) =>
					decodeFootprint(
						structuredClone(row.footprintJson),
						`postgres:${workspaceId}/${project}/${row.stage}/${row.attempt}`,
					),
				);
			},

			async deleteFootprint(project, stage, attempt) {
				const workspaceId = currentWorkspaceId();
				await consoleDb
					.delete(footprints)
					.where(
						and(
							eq(footprints.workspaceId, workspaceId),
							eq(footprints.project, project),
							eq(footprints.stage, stage),
							eq(footprints.attempt, attempt),
						),
					);
			},

			async putCatalog(project, fingerprint, catalog) {
				const workspaceId = currentWorkspaceId();
				const updatedAt = nowIso();
				await consoleDb
					.insert(catalogs)
					.values({
						workspaceId,
						project,
						fingerprint,
						catalogJson: catalog,
						updatedAt,
					})
					.onConflictDoUpdate({
						target: [
							catalogs.workspaceId,
							catalogs.project,
							catalogs.fingerprint,
						],
						set: { catalogJson: catalog, updatedAt },
					});
			},

			async getCatalog(project, fingerprint) {
				const workspaceId = currentWorkspaceId();
				const [row] = await consoleDb
					.select({ catalogJson: catalogs.catalogJson })
					.from(catalogs)
					.where(
						and(
							eq(catalogs.workspaceId, workspaceId),
							eq(catalogs.project, project),
							eq(catalogs.fingerprint, fingerprint),
						),
					)
					.limit(1);
				return row?.catalogJson ?? undefined;
			},

			async putModel(project, fingerprint, model) {
				const workspaceId = currentWorkspaceId();
				const updatedAt = nowIso();
				await consoleDb
					.insert(catalogs)
					.values({
						workspaceId,
						project,
						fingerprint,
						modelJson: model,
						updatedAt,
					})
					.onConflictDoUpdate({
						target: [
							catalogs.workspaceId,
							catalogs.project,
							catalogs.fingerprint,
						],
						set: { modelJson: model, updatedAt },
					});
			},

			async getModel(project, fingerprint) {
				const workspaceId = currentWorkspaceId();
				const [row] = await consoleDb
					.select({ modelJson: catalogs.modelJson })
					.from(catalogs)
					.where(
						and(
							eq(catalogs.workspaceId, workspaceId),
							eq(catalogs.project, project),
							eq(catalogs.fingerprint, fingerprint),
						),
					)
					.limit(1);
				return row?.modelJson ?? undefined;
			},

			async putStoryboard(project, fingerprint, storyboard) {
				const workspaceId = currentWorkspaceId();
				const updatedAt = nowIso();
				await consoleDb
					.insert(catalogs)
					.values({
						workspaceId,
						project,
						fingerprint,
						storyboardJson: storyboard,
						updatedAt,
					})
					.onConflictDoUpdate({
						target: [
							catalogs.workspaceId,
							catalogs.project,
							catalogs.fingerprint,
						],
						set: { storyboardJson: storyboard, updatedAt },
					});
			},

			async getStoryboard(project, fingerprint) {
				const workspaceId = currentWorkspaceId();
				const [row] = await consoleDb
					.select({ storyboardJson: catalogs.storyboardJson })
					.from(catalogs)
					.where(
						and(
							eq(catalogs.workspaceId, workspaceId),
							eq(catalogs.project, project),
							eq(catalogs.fingerprint, fingerprint),
						),
					)
					.limit(1);
				return row?.storyboardJson ?? undefined;
			},

			async listProjects() {
				const workspaceId = currentWorkspaceId();
				const [rRows, cRows, pRows, resRows, fRows] = await Promise.all([
					consoleDb
						.selectDistinct({ project: receipts.project })
						.from(receipts)
						.where(eq(receipts.workspaceId, workspaceId)),
					consoleDb
						.selectDistinct({ project: projectConfigs.project })
						.from(projectConfigs)
						.where(eq(projectConfigs.workspaceId, workspaceId)),
					consoleDb
						.selectDistinct({ project: previews.project })
						.from(previews)
						.where(eq(previews.workspaceId, workspaceId)),
					consoleDb
						.selectDistinct({ project: resources.project })
						.from(resources)
						.where(eq(resources.workspaceId, workspaceId)),
					consoleDb
						.selectDistinct({ project: footprints.project })
						.from(footprints)
						.where(eq(footprints.workspaceId, workspaceId)),
				]);
				return [
					...new Set([
						...rRows.map((r) => r.project),
						...cRows.map((r) => r.project),
						...pRows.map((r) => r.project),
						...resRows.map((r) => r.project),
						...fRows.map((r) => r.project),
					]),
				].sort();
			},

			async listPreviews(project) {
				const workspaceId = currentWorkspaceId();
				const [pRows, currentReceipts] = await Promise.all([
					consoleDb
						.select()
						.from(previews)
						.where(
							and(
								eq(previews.workspaceId, workspaceId),
								eq(previews.project, project),
							),
						),
					readStoredReceipts(workspaceId, project),
				]);
				return previewRecordsWithReceipts(
					pRows.map((row) => row.recordJson),
					currentReceipts,
				).sort((a, b) => a.name.localeCompare(b.name));
			},

			async getPreview(project, name) {
				const { effective } = await readPreviewState(
					currentWorkspaceId(),
					project,
					name,
				);
				return effective;
			},

			async putPreviewIfUnchanged(project, preview, expected) {
				const workspaceId = currentWorkspaceId();
				const { effective, rowVersion } = await readPreviewState(
					workspaceId,
					project,
					preview.name,
				);
				if (!samePreview(effective, expected)) return false;
				const updatedAt = nowIso();
				if (rowVersion === undefined) {
					const inserted = await consoleDb
						.insert(previews)
						.values({
							workspaceId,
							project,
							name: preview.name,
							recordJson: preview,
							version: 1,
							updatedAt,
						})
						.onConflictDoNothing()
						.returning({ version: previews.version });
					return inserted.length > 0;
				}
				const updated = await consoleDb
					.update(previews)
					.set({
						recordJson: preview,
						version: rowVersion + 1,
						updatedAt,
					})
					.where(
						and(
							eq(previews.workspaceId, workspaceId),
							eq(previews.project, project),
							eq(previews.name, preview.name),
							eq(previews.version, rowVersion),
						),
					)
					.returning({ version: previews.version });
				return updated.length > 0;
			},

			async deletePreviewIfUnchanged(project, expected) {
				const workspaceId = currentWorkspaceId();
				const { effective, rowVersion } = await readPreviewState(
					workspaceId,
					project,
					expected.name,
				);
				if (!samePreview(effective, expected)) return false;
				if (rowVersion === undefined) return true;
				const deleted = await consoleDb
					.delete(previews)
					.where(
						and(
							eq(previews.workspaceId, workspaceId),
							eq(previews.project, project),
							eq(previews.name, expected.name),
							eq(previews.version, rowVersion),
						),
					)
					.returning({ version: previews.version });
				return deleted.length > 0;
			},

			async listResources(project) {
				const workspaceId = currentWorkspaceId();
				const rows = await consoleDb
					.select()
					.from(resources)
					.where(
						and(
							eq(resources.workspaceId, workspaceId),
							eq(resources.project, project),
						),
					);
				return rows
					.map((row) => decodeResourceInstance(row.recordJson))
					.sort(
						(a, b) =>
							instanceStage(a).localeCompare(instanceStage(b)) ||
							a.name.localeCompare(b.name),
					);
			},

			async getResource(project, stage, kind, name) {
				const workspaceId = currentWorkspaceId();
				const [row] = await consoleDb
					.select()
					.from(resources)
					.where(
						and(
							eq(resources.workspaceId, workspaceId),
							eq(resources.project, project),
							eq(resources.stage, stage),
							eq(resources.kind, kind),
							eq(resources.name, name),
						),
					)
					.limit(1);
				return row ? decodeResourceInstance(row.recordJson) : undefined;
			},

			async putResourceIfUnchanged(project, instance, expected) {
				const workspaceId = currentWorkspaceId();
				const stage = instanceStage(instance);
				const [existing] = await consoleDb
					.select()
					.from(resources)
					.where(
						and(
							eq(resources.workspaceId, workspaceId),
							eq(resources.project, project),
							eq(resources.stage, stage),
							eq(resources.kind, instance.kind),
							eq(resources.name, instance.name),
						),
					)
					.limit(1);
				const current = existing
					? decodeResourceInstance(existing.recordJson)
					: undefined;
				if (!sameRecord(current, expected)) return false;
				const normalized = JSON.parse(
					JSON.stringify(decodeResourceInstance(instance)),
				) as ResourceRecord;
				const updatedAt = nowIso();
				if (!existing) {
					const inserted = await consoleDb
						.insert(resources)
						.values({
							workspaceId,
							project,
							stage,
							kind: instance.kind,
							name: instance.name,
							recordJson: normalized,
							version: 1,
							updatedAt,
						})
						.onConflictDoNothing()
						.returning({ version: resources.version });
					return inserted.length > 0;
				}
				const updated = await consoleDb
					.update(resources)
					.set({
						recordJson: normalized,
						version: existing.version + 1,
						updatedAt,
					})
					.where(
						and(
							eq(resources.workspaceId, workspaceId),
							eq(resources.project, project),
							eq(resources.stage, stage),
							eq(resources.kind, instance.kind),
							eq(resources.name, instance.name),
							eq(resources.version, existing.version),
						),
					)
					.returning({ version: resources.version });
				return updated.length > 0;
			},

			async deleteResourceIfUnchanged(project, expected) {
				const workspaceId = currentWorkspaceId();
				const stage = instanceStage(expected);
				const [existing] = await consoleDb
					.select()
					.from(resources)
					.where(
						and(
							eq(resources.workspaceId, workspaceId),
							eq(resources.project, project),
							eq(resources.stage, stage),
							eq(resources.kind, expected.kind),
							eq(resources.name, expected.name),
						),
					)
					.limit(1);
				if (!existing) return false;
				if (!sameRecord(decodeResourceInstance(existing.recordJson), expected))
					return false;
				const deleted = await consoleDb
					.delete(resources)
					.where(
						and(
							eq(resources.workspaceId, workspaceId),
							eq(resources.project, project),
							eq(resources.stage, stage),
							eq(resources.kind, expected.kind),
							eq(resources.name, expected.name),
							eq(resources.version, existing.version),
						),
					)
					.returning({ version: resources.version });
				return deleted.length > 0;
			},
		},

		state: async () => ({ backendUrl: "file:///dev/null", env: {} }),
		check: async () => [
			{
				name: "Control Plane Postgres",
				ok: true,
				detail: `workspace ${currentWorkspaceId()}`,
			},
		],
	};
}
