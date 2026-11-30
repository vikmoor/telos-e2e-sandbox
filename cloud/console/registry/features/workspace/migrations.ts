import { clock } from "telos/clock";
import type { ConfigDocument, DeployOrigin } from "telos/platform";
import {
	CONSOLE_RECORDS_PROJECT,
	CONSOLE_STORES,
	insertProject,
	migrateConnections,
	readProjects,
	upgradeConfigDocument,
	upgradeTarget,
} from "telos/platform";
import type { Catalog } from "~registry/domain/catalog.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import { currentDocument } from "../config/settings.ts";
import {
	type ArchivedDeploy,
	archiveHistory,
	readHistory,
} from "../deploys/history.ts";
import { summarize, urlOf } from "../deploys/summary.ts";
import { legacyDeploys } from "./legacy.ts";

/** A run as an earlier console stored it: only what migrating reads of it. */
type StoredRun = {
	readonly id: string;
	readonly status: "queued" | "running" | "succeeded" | "failed";
	readonly createdAt: string;
	readonly error?: string;
	readonly request: {
		readonly project: string;
		readonly action: string;
		readonly origin: DeployOrigin;
		readonly target: Parameters<typeof upgradeTarget>[0];
	};
};

const APP = CONSOLE_RECORDS_PROJECT;
const MIGRATIONS = CONSOLE_STORES.migrations.stage;
const VERSION = "model-v4";

/**
 * Bring one project's stored document to the current version, keeping the
 * document as it was. The first backup is the oldest shape and is never
 * overwritten; a later upgrade keeps its own under the version it replaced,
 * since upgrading from version 3 drops database entries someone may
 * still want to read when creating those databases as resources.
 */
async function upgradeConfig(name: string): Promise<void> {
	const store = hostPort.secrets;
	const config = await hostPort.records.getConfig(name);
	if (!config || config.version === 5) return;
	const receipts = await hostPort.records.listReceipts(name);
	const latest = [...receipts].sort((a, b) =>
		b.deployedAt.localeCompare(a.deployedAt),
	)[0];
	const catalog = (
		latest
			? await hostPort.records.getCatalog(name, latest.catalogFingerprint)
			: undefined
	) as Catalog | undefined;
	const names = latest
		? {
				runtimes: latest.runtimes.map((r) => r.name),
				databases: (catalog?.databases ?? latest.databases).map((r) => r.name),
				webApps: (catalog?.webApps ?? latest.webApps).map((r) => r.name),
			}
		: undefined;
	const upgraded = upgradeConfigDocument(config, names) as ConfigDocument;
	if (upgraded.version !== 5)
		throw new Error(
			`${name}: legacy configuration needs a recorded resource inventory before migration.`,
		);
	const first = `config:${name}`;
	const backup = (await store.get(APP, MIGRATIONS, first))
		? `${first}:v${String((config as { version?: unknown }).version)}`
		: first;
	if (!(await store.get(APP, MIGRATIONS, backup)))
		await store.set(APP, MIGRATIONS, backup, JSON.stringify(config));
	if (!(await hostPort.records.putConfigIfUnchanged(name, upgraded, config)))
		throw new Error(`${name}: configuration changed during migration; retry.`);
}

/**
 * Runs under the workspace worker lease, before any work is started or
 * reconciled. Configuration backups and legacy deployment records are
 * retained.
 */
export async function migrateWorkspace(): Promise<void> {
	await migrateModel();
}

async function migrateModel(): Promise<void> {
	const store = hostPort.secrets;
	if (await store.get(APP, MIGRATIONS, VERSION)) {
		// The document's shape moves on its own schedule: a workspace already on this model may still hold earlier documents.
		for (const name of new Set([
			...(await readProjects(hostPort)).map((p) => p.name),
			...(await hostPort.records.listProjects()),
		]))
			await upgradeConfig(name);
		return;
	}
	await migrateConnections(hostPort, () => clock.iso());
	for (const key of await store.list(APP, "repositories")) {
		const raw = await store.get(APP, "repositories", key);
		if (!raw) continue;
		const link = JSON.parse(raw) as {
			app: string;
			repository: string;
			directory: string;
			linkedAt: string;
		};
		if (!(await readProjects(hostPort)).some((p) => p.name === link.app))
			await insertProject(hostPort, {
				name: link.app,
				repository: link.repository,
				directory: link.directory,
				createdAt: link.linkedAt,
			});
	}
	const records = await readProjects(hostPort);
	for (const name of await hostPort.records.listProjects())
		if (!records.some((r) => r.name === name))
			await insertProject(hostPort, { name, createdAt: clock.iso() });
	const legacy = await legacyDeploys();
	if (legacy.some((r) => r.status === "queued" || r.status === "running"))
		throw new Error(
			"Finish legacy deployment jobs before migrating the workspace.",
		);
	const oldRaw = await store.get(APP, "deploys", "RunsV2");
	const old = oldRaw ? (JSON.parse(oldRaw) as StoredRun[]) : [];
	if (
		old.some(
			(r) =>
				!["deploy", "destroy"].includes(r.request.action) &&
				["queued", "running"].includes(r.status),
		)
	)
		throw new Error(
			"Finish legacy bulk cleanup before migrating the workspace.",
		);
	// Preserve in-flight and retryable frozen requests without changing their inputs.
	const currentRaw = await store.get(
		APP,
		CONSOLE_STORES.runs.stage,
		CONSOLE_STORES.runs.name,
	);
	const current = currentRaw ? (JSON.parse(currentRaw) as StoredRun[]) : [];
	const merged = [
		...current,
		...old.filter(
			(r) =>
				["deploy", "destroy"].includes(r.request.action) &&
				!current.some((n) => n.id === r.id),
		),
	];
	if (
		!(await store.compareAndSet(
			APP,
			CONSOLE_STORES.runs.stage,
			CONSOLE_STORES.runs.name,
			currentRaw,
			JSON.stringify(merged),
		))
	)
		throw new Error("Deployments changed during migration; retry.");
	for (const name of new Set([
		...(await readProjects(hostPort)).map((p) => p.name),
		...legacy.map((r) => r.project),
		...old.map((r) => r.request.project),
	])) {
		const receipts = await hostPort.records.listReceipts(name);
		const config = await hostPort.records.getConfig(name);
		await upgradeConfig(name);
		// A receipt from before preview records reads as its preview's record at the storage boundary (`previewRecordsWithReceipts`).
		const previews = await hostPort.records.listPreviews(name);
		const history: ArchivedDeploy[] = [
			...(await readHistory(name)),
			...legacy.filter((r) => r.project === name),
		];
		for (const target of new Set(
			[
				...receipts.map((r) => r.stage),
				...Object.keys(currentDocument(config)?.environments ?? {}),
				...legacy
					.filter((r) => r.project === name)
					.map((r) => (r.kind === "reap" ? "" : r.target.name)),
				...old
					.filter((r) => r.request.project === name)
					.map((r) => upgradeTarget(r.request.target).name),
			].filter(Boolean),
		)) {
			for (const receipt of await hostPort.records.listDeploys(name, target)) {
				if (
					merged.some((r) => r.id === receipt.runId) ||
					history.some(
						(h) =>
							h.kind !== "reap" &&
							h.target.name === target &&
							h.receipt?.id === receipt.deployedAt,
					)
				)
					continue;
				const summary = summarize(receipt);
				const base = previews.find(
					(preview) => preview.name === target,
				)?.environment;
				history.push({
					kind: "cli",
					id: receipt.deployedAt,
					project: name,
					target: base
						? { kind: "preview", name: target, environment: base }
						: { kind: "environment", name: target },
					action: "deploy",
					status: "succeeded",
					createdAt: receipt.deployedAt,
					finishedAt: receipt.deployedAt,
					receipt: summary,
					...(urlOf(summary) ? { url: urlOf(summary) as string } : {}),
				});
			}
		}
		for (const run of old.filter(
			(r) =>
				r.request.project === name &&
				!["deploy", "destroy"].includes(r.request.action),
		))
			history.push({
				kind: "reap",
				id: run.id,
				project: name,
				origin: run.request.origin,
				status: run.status,
				createdAt: run.createdAt,
				...(run.error ? { error: run.error } : {}),
			});
		await archiveHistory(history);
	}
	await store.set(APP, MIGRATIONS, VERSION, clock.iso());
}
