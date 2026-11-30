import { type ComponentNames, type Target, targetStage } from "telos/platform";
import type { Catalog, Receipt } from "~registry/domain/catalog.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import {
	environmentSource,
	inspectionCatalog,
	readInspection,
} from "./requirements.ts";

export type DeclaredComponents = ComponentNames & {
	/** The catalog fingerprint the names came from, so the UI can say how current they are. */
	readonly fingerprint: string;
	readonly recordedAt: string;
	readonly sha?: string;
};

/**
 * The components the application declares, by kind and name: runtimes, web
 * apps, and databases, for one environment's (or preview's) exact source.
 * Never borrowed from another environment.
 */
export async function declaredComponents(
	project: string,
	target?: Target,
	branch?: string,
): Promise<DeclaredComponents | undefined> {
	if (!target) return undefined;
	const source = await environmentSource(project, target, branch);
	if (source) {
		const catalog = await inspectionCatalog(source);
		const inspection = await readInspection(source);
		return catalog
			? {
					runtimes: catalog.layout.runtimes.map((r) => r.name),
					databases: catalog.databases.map((r) => r.name),
					webApps: catalog.webApps.map((r) => r.name),
					fingerprint: catalog.fingerprint,
					recordedAt: inspection?.createdAt ?? "",
					sha: source.sha,
				}
			: undefined;
	}
	// Read-only, unlinked historical environments use only their own deployment.
	const newest = (await hostPort.records.getReceipt(
		project,
		targetStage(target),
	)) as Receipt | undefined;
	if (!newest) return undefined;
	const catalog = (await hostPort.records.getCatalog(
		project,
		newest.catalogFingerprint,
	)) as Catalog | undefined;
	return {
		runtimes: newest.runtimes.map((runtime) => runtime.name),
		databases: (catalog?.databases ?? newest.databases).map((d) => d.name),
		webApps: (catalog?.webApps ?? newest.webApps).map((w) => w.name),
		fingerprint: newest.catalogFingerprint,
		recordedAt: newest.deployedAt,
	};
}
