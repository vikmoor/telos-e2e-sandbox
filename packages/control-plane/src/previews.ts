import {
	type DeploymentReceipt,
	type Host,
	type PreviewContext,
	type PreviewRecord,
	previewBaseProblem,
	previewOriginated,
	previewSourceProblem,
	type SourceIdentity,
	type TelosConfig,
} from "telos/platform";
import { loadConfig } from "./config.ts";
import { localHost } from "./local-host.ts";
import {
	type BasePreviewSettings,
	basePreviewSettings,
	previewBases,
	type StageScope,
} from "./scope.ts";

/** How this stage takes part in previews (`PreviewContext`), or undefined when it does not. */
export async function previewContext(
	config: TelosConfig,
	host: Host,
	project: string,
	scope: StageScope,
): Promise<PreviewContext | undefined> {
	const own =
		scope.target.kind === "environment"
			? basePreviewSettings(config, scope.target.name)
			: undefined;
	// A preview's data policy is for its resource instances (`bindDatabases`), never the stage's providers.
	if (own) {
		const {
			ttlHours: _ttl,
			data: _data,
			databases: _databases,
			...shared
		} = own;
		return { ...shared, role: "base" };
	}
	if (!scope.previewSettings) return undefined;
	const {
		ttlHours: _ttl,
		data: _data,
		databases: _databases,
		...shared
	} = scope.previewSettings;
	const baseReceipt = await host.records.getReceipt(
		project,
		scope.previewSettings.base,
	);
	return {
		...shared,
		role: "preview",
		...(baseReceipt ? { baseReceipt } : {}),
	};
}

/**
 * A preview's record as of `at`: written when its deploy starts, so the
 * preview exists before anything is made for it, and again once a deploy
 * succeeds (`deployed`), renewing the expiry. Its base and source never
 * change; other facts are kept from `previous` unless given.
 */
export function previewRecord(
	previewSettings: BasePreviewSettings,
	name: string,
	at: string,
	origin: {
		/** A pull request's, or by hand: no preview is made for a branch (`PreviewOriginated`). */
		readonly origin?: PreviewRecord["origin"];
		readonly number?: number;
		readonly sha?: string;
		readonly branch?: string;
		readonly deployed?: boolean;
		/** The repository and directory deployed, when the deploy knows it (a console run's). */
		readonly source?: SourceIdentity;
	} = {},
	previous?: PreviewRecord,
): PreviewRecord {
	const problem =
		previewBaseProblem(
			{ kind: "preview", name, environment: previewSettings.base },
			previous,
		) ??
		(previous?.source && origin.source
			? previewSourceProblem(previous, previous.source, origin.source)
			: undefined);
	if (problem) throw new Error(problem);
	const source = previous?.source ?? origin.source;
	const expires = new Date(at);
	expires.setUTCHours(expires.getUTCHours() + previewSettings.ttlHours);
	const sha = origin.sha ?? previous?.sha;
	const deployedAt = origin.deployed ? at : previous?.deployedAt;
	return {
		name,
		environment: previous?.environment ?? previewSettings.base,
		...previewOriginated({
			origin: origin.origin ?? previous?.origin,
			number: origin.number ?? previous?.number,
			branch: origin.branch ?? previous?.branch,
		}),
		...(sha ? { sha } : {}),
		createdAt: previous?.createdAt ?? at,
		...(deployedAt ? { deployedAt } : {}),
		expiresAt: expires.toISOString(),
		// Decided by `bindDatabases`, never here.
		resources: previous?.resources ?? [],
		...(source ? { source } : {}),
	};
}

/** How many times `updatePreview` reads, derives, and writes again when its write meets a changed record. */
const PREVIEW_WRITE_ATTEMPTS = 3;

/**
 * Change a preview's record: read it, derive what to write (`change` throws
 * to refuse, or returns undefined to write nothing), and write it only if
 * the record is unchanged; otherwise read and derive again, so every check
 * in `change` runs on what is on file. Returns the record as it stands.
 */
export async function updatePreview(
	host: Host,
	project: string,
	name: string,
	change: (
		previous: PreviewRecord | undefined,
	) => Promise<PreviewRecord | undefined> | PreviewRecord | undefined,
): Promise<PreviewRecord | undefined> {
	for (let attempt = 1; ; attempt++) {
		const previous = await host.records.getPreview(project, name);
		const next = await change(previous);
		if (!next) return previous;
		if (await host.records.putPreviewIfUnchanged(project, next, previous))
			return next;
		if (attempt >= PREVIEW_WRITE_ATTEMPTS)
			throw new Error(
				`Preview ${name}'s record kept changing while this deploy was writing it: something else is deploying or removing it. Try again once that has finished.`,
			);
	}
}

/** A preview, its current receipt when a deploy of it has succeeded, and whether its TTL has passed. */
export type PreviewStatus = {
	/** Absent while its first deploy has not succeeded. */
	readonly receipt?: DeploymentReceipt;
	readonly preview: PreviewRecord;
	readonly expired: boolean;
};

/** Every preview of the project on its host, deployed or not yet, oldest expiry first. */
export async function listPreviews(options: {
	readonly root: string;
	readonly application: string;
	readonly now?: Date;
}): Promise<readonly PreviewStatus[]> {
	const config = await loadConfig(options.root);
	const host = previewHost(options.root, config);
	const previews = await host.records.listPreviews(options.application);
	return previewStatuses(
		await host.records.listReceipts(options.application),
		previews,
		options.now,
	);
}

/** Where preview records live: this machine when the base environment's provider runs here, else the config's host. */
export function previewHost(root: string, config: TelosConfig): Host {
	const bases = previewBases(config);
	const allLocal = bases.every(
		(base) => config.environments[base]?.provider.name === "local",
	);
	if (bases.length === 0 || allLocal) return localHost(root);
	return config.host ?? localHost(root);
}

/**
 * Every preview the host lists, with its receipt, and whether it has
 * expired, oldest expiry first.
 */
export function previewStatuses(
	receipts: readonly DeploymentReceipt[],
	previews: readonly PreviewRecord[] = [],
	now: Date = new Date(),
): readonly PreviewStatus[] {
	return previews
		.map((preview): PreviewStatus => {
			const receipt = receipts.find(
				(candidate) => candidate.stage === preview.name,
			);
			return {
				...(receipt ? { receipt } : {}),
				preview,
				expired: new Date(preview.expiresAt) <= now,
			};
		})
		.sort((left, right) =>
			left.preview.expiresAt.localeCompare(right.preview.expiresAt),
		);
}
