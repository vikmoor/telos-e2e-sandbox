import type { ProviderSummary } from "./contract.ts";
import { decodePreviewRecord, type PreviewRecord } from "./previews.ts";
import {
	filedAt,
	type ResourceInstanceRef,
	type ResourceKind,
	type ResourceRecord,
} from "./resources.ts";
import { isTarget, type Target, targetLabel, targetStage } from "./targets.ts";

/**
 * One declared database as a receipt records it: answered by a resource
 * instance with the access generation the deploy gave the application, or
 * realized inside the stage by a whole-stage provider (`local`).
 */
export type ReceiptDatabase = {
	readonly name: string;
	/** Migrations applied by the last migration run. */
	readonly applied?: readonly string[];
	readonly provider?: string;
	/** The resource this declared name was bound to; the declared name for one the stage realized. */
	readonly resource: string;
} & (
	| {
			/** The instance that answered: the stage's own, or for a preview that shares one, its base's. */
			readonly instance: ResourceInstanceRef;
			/** The access generation the deploy gave the application, compared by `accessDrift`. */
			readonly generation: string;
			readonly realizedBy?: undefined;
	  }
	| {
			/** Realized by the stage's own provider, with no resource instance. */
			readonly realizedBy: "stage";
			readonly instance?: undefined;
			readonly generation?: undefined;
	  }
);

/**
 * What was recorded after realizing a stage, stored as it is read (through
 * `decodeReceipt`). No secrets, no credentials.
 */
export type DeploymentReceipt = {
	/** Console attempt that produced this receipt. */
	readonly runId?: string;
	readonly commit?: string;
	/** For a console deploy: the revision of the whole settings document it was frozen with. For display only. */
	readonly documentRevision?: string;
	/** For a console deploy, the run's deployment-settings revision: its target's effective settings alone. */
	readonly settingsRevision?: string;
	readonly version: 1;
	readonly application: string;
	readonly stage: string;
	/** What deployed: the environment, or the preview and its base. */
	readonly target: Target;
	/** The provider(s) that realized the stage, joined with `+` when several did. */
	readonly provider: string;
	readonly deployedAt: string;
	readonly catalogFingerprint: string;
	readonly runtimes: readonly {
		readonly name: string;
		readonly sha256: string;
		readonly tracing?: "enabled" | "disabled" | "unsupported";
		readonly url?: string;
		readonly provider?: string;
	}[];
	readonly databases: readonly ReceiptDatabase[];
	readonly buckets?: readonly ReceiptDatabase[];
	readonly caches?: readonly ReceiptDatabase[];
	readonly webApps: readonly {
		readonly name: string;
		readonly url?: string;
		readonly provider?: string;
	}[];
	/** Provider-specific, non-secret details worth showing (resource ids, paths). */
	readonly details?: Readonly<Record<string, string>>;
	/** Each provider the stage used and what it was responsible for. */
	readonly providers?: readonly ProviderSummary[];
};

/**
 * Whether a deployed application uses the access its database's record
 * names now: `current`; `earlier`, replaced since the deploy and in use
 * until the next one; `uncertain`, the record is no longer ready
 * (provisioned again and failed, or in flight) so it vouches for nothing;
 * or `unknown`, no record answers there now.
 */
export type DeployedAccess = "current" | "earlier" | "uncertain" | "unknown";

/** One database of a receipt answered by an instance, and how its deployed access compares with the record on file (`accessDrift`). */
export type AccessDrift = {
	/** The declared name. */
	readonly database: string;
	readonly resource: string;
	readonly instance: ResourceInstanceRef;
	readonly access: DeployedAccess;
};

/** Compare each database's deployed access with what its record names now; stage-realized databases are left out. */
export function accessDrift(
	receipt: Pick<DeploymentReceipt, "databases" | "buckets" | "caches">,
	instances: readonly ResourceRecord[],
): readonly AccessDrift[] {
	return receiptResources(receipt).flatMap((database): AccessDrift[] => {
		const instance = database.instance;
		if (!instance) return [];
		const record = instances.find((candidate) => filedAt(candidate, instance));
		// A record that is not ready (provisioned again and failed, or in flight) keeps its generation but vouches for nothing.
		const access: DeployedAccess = !record
			? "unknown"
			: record.status !== "ready"
				? "uncertain"
				: database.generation === record.generation
					? "current"
					: "earlier";
		return [
			{
				database: database.name,
				resource: database.resource,
				instance,
				access,
			},
		];
	});
}

/**
 * What to tell someone whose deployed application's access to `drift`'s
 * database is not the current one, by `drift.access`: `earlier` (replaced
 * since the deploy), `uncertain` (the record is not ready), or `unknown`
 * (no record on file).
 */
export function accessProblem(stage: string, drift: AccessDrift): string {
	const what =
		drift.database === drift.resource
			? `${drift.instance.kind} ${drift.database}`
			: `${drift.instance.kind} ${drift.database} (${drift.resource})`;
	const where = targetStage(drift.instance.owner);
	switch (drift.access) {
		case "uncertain":
			return `What the deployed application of ${stage} reaches through ${what} in ${where} cannot be confirmed: the ${drift.instance.kind} was provisioned again and that did not complete (or is in progress). It is confirmed once the instance is ready and ${stage} is deployed again.`;
		case "unknown":
			return `The database this deploy of ${stage} used, ${what} in ${where}, is no longer on record. Deploy ${stage} again.`;
		default:
			return `The deployed application of ${stage} still uses the earlier access of ${what} in ${where}: its access changed after this deploy (a connection URL replaced, or the instance provisioned again). Deploy ${stage} again to apply it; a changed access is not deployed by itself, even where deploys follow pushes.`;
	}
}

/** Whether two receipts are the same deploy's: same stage, deploy time, and run. What conditional receipt writes compare. */
export function sameReceipt(
	left: Pick<DeploymentReceipt, "stage" | "deployedAt" | "runId">,
	right: Pick<DeploymentReceipt, "stage" | "deployedAt" | "runId">,
): boolean {
	return (
		left.stage === right.stage &&
		left.deployedAt === right.deployedAt &&
		(left.runId ?? "") === (right.runId ?? "")
	);
}

/** Whether `value` is absent or of `type`, as an optional field of a stored record must be. */
const optional = (value: unknown, type: "string" | "boolean") =>
	value === undefined || typeof value === type;

/** Whether `value` is an array of strings. */
const strings = (value: unknown): boolean =>
	Array.isArray(value) && value.every((entry) => typeof entry === "string");

/** Why a stored receipt database is not in the current shape, or undefined when it is. */
function receiptResourceProblem(
	database: unknown,
	kind: ResourceKind,
): string | undefined {
	const entry = (database ?? {}) as Partial<Record<string, unknown>>;
	if (typeof entry.name !== "string" || typeof entry.resource !== "string")
		return `a ${kind} names no resource`;
	if (
		(entry.applied !== undefined && !strings(entry.applied)) ||
		!optional(entry.provider, "string")
	)
		return `${kind} ${entry.name} records its migrations or provider in another shape`;
	if (entry.realizedBy === "stage")
		return entry.instance === undefined && entry.generation === undefined
			? undefined
			: `${kind} ${entry.name} is both realized by the stage and answered by an instance`;
	const instance = (entry.instance ?? {}) as Partial<Record<string, unknown>>;
	return instance.kind === kind &&
		typeof instance.name === "string" &&
		isTarget(instance.owner) &&
		typeof entry.generation === "string"
		? undefined
		: `${kind} ${entry.name} names no instance and access generation`;
}

/**
 * Whether `value` is an array of entries each with the string fields
 * `required` and, where present, the string fields `optionals`, as a
 * receipt's runtimes and web apps are.
 */
function entriesWith(
	value: unknown,
	required: readonly string[],
	optionals: readonly string[] = ["url", "provider"],
): boolean {
	return (
		Array.isArray(value) &&
		value.every((entry) => {
			if (!entry || typeof entry !== "object") return false;
			const fields = entry as Record<string, unknown>;
			return (
				required.every((field) => typeof fields[field] === "string") &&
				optionals.every((field) => optional(fields[field], "string"))
			);
		})
	);
}

/** Whether `value` is a receipt's provider summaries (`ProviderSummary`). */
function providerSummaries(value: unknown): boolean {
	return (
		Array.isArray(value) &&
		value.every((entry) => {
			const summary = (entry ?? {}) as Partial<Record<string, unknown>>;
			return (
				typeof summary.name === "string" &&
				typeof summary.main === "boolean" &&
				strings(summary.kinds) &&
				strings(summary.requiredSecrets)
			);
		})
	);
}

/** Why a stored receipt is not in the current shape, or undefined when it is. */
function storedReceiptProblem(
	receipt: Partial<Record<string, unknown>>,
): string | undefined {
	if (receipt.version !== 1) return "its version is not one Telos writes";
	if (
		typeof receipt.application !== "string" ||
		typeof receipt.stage !== "string"
	)
		return "it names no application and stage";
	if (!isTarget(receipt.target)) return "it names no target";
	if (receipt.target.name !== receipt.stage)
		return `its target is ${targetLabel(receipt.target)}, another stage`;
	if (typeof receipt.deployedAt !== "string") return "it has no deploy time";
	if (typeof receipt.provider !== "string") return "it names no provider";
	if (typeof receipt.catalogFingerprint !== "string")
		return "it has no catalog fingerprint";
	if (
		!optional(receipt.runId, "string") ||
		!optional(receipt.commit, "string") ||
		!optional(receipt.documentRevision, "string") ||
		!optional(receipt.settingsRevision, "string")
	)
		return "its run, commit, or revisions are not ones Telos writes";
	if (
		receipt.details !== undefined &&
		(!receipt.details ||
			typeof receipt.details !== "object" ||
			Array.isArray(receipt.details) ||
			!Object.values(receipt.details).every(
				(detail) => typeof detail === "string",
			))
	)
		return "its details are not text";
	if (receipt.providers !== undefined && !providerSummaries(receipt.providers))
		return "its providers are not listed as Telos writes them";
	if (!entriesWith(receipt.runtimes, ["name", "sha256"]))
		return "it lists no runtimes";
	if (!entriesWith(receipt.webApps, ["name"])) return "it lists no web apps";
	if (!Array.isArray(receipt.databases)) return "it lists no databases";
	for (const [kind, entries] of [
		["database", receipt.databases],
		["bucket", receipt.buckets],
		["cache", receipt.caches],
	] as const) {
		if (entries === undefined) continue;
		if (!Array.isArray(entries)) return `its ${kind} bindings are not a list`;
		const problem = entries
			.map((entry) => receiptResourceProblem(entry, kind))
			.find(Boolean);
		if (problem) return problem;
	}
	return undefined;
}

/** Read a stored receipt; every host reads through here. Any other shape is refused. */
export function decodeReceipt(stored: unknown): DeploymentReceipt {
	const receipt = (stored ?? {}) as Partial<Record<string, unknown>>;
	const problem = storedReceiptProblem(receipt);
	if (problem)
		throw new Error(
			`The stored receipt of ${String(receipt.stage)} cannot be read: ${problem}. It was written by an earlier Telos; remove the stage's application and deploy it again.`,
		);
	return receipt as DeploymentReceipt;
}

/**
 * A preview record read from a preview's receipt left without one (a
 * removal cut short between deleting the two). It reads as made by hand
 * and already expired, so its removal is finished like any expired one's.
 */
export function previewRecordFromReceipt(
	receipt: Pick<DeploymentReceipt, "stage" | "deployedAt" | "target">,
): PreviewRecord | undefined {
	const target = receipt.target;
	if (target?.kind !== "preview" || target.name !== receipt.stage)
		return undefined;
	return decodePreviewRecord({
		name: receipt.stage,
		origin: "manual",
		environment: target.environment,
		createdAt: receipt.deployedAt,
		deployedAt: receipt.deployedAt,
		expiresAt: receipt.deployedAt,
		resources: [],
	});
}

/**
 * A project's previews as hosts list them: its records, plus one read from
 * each receipt left without one, so nothing past the storage boundary meets
 * a preview's receipt without its record.
 */
export function previewRecordsWithReceipts(
	stored: readonly unknown[],
	receipts: readonly Pick<
		DeploymentReceipt,
		"stage" | "deployedAt" | "target"
	>[],
): PreviewRecord[] {
	const records = stored.map(decodePreviewRecord);
	const read = receipts.flatMap((receipt) => {
		if (records.some((record) => record.name === receipt.stage)) return [];
		const preview = previewRecordFromReceipt(receipt);
		return preview ? [preview] : [];
	});
	return [...records, ...read];
}

/** Every resource binding recorded by a deployment. Older receipts omit buckets and caches. */
export function receiptResources(
	receipt: Pick<DeploymentReceipt, "databases" | "buckets" | "caches">,
): readonly ReceiptDatabase[] {
	return [
		...receipt.databases,
		...(receipt.buckets ?? []),
		...(receipt.caches ?? []),
	];
}
