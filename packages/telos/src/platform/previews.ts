import { canonicalJson } from "./placement.ts";
import {
	isResourceKind,
	type PreviewResourceUse,
	type ResourceRecord,
} from "./resources.ts";
import {
	readSourceIdentity,
	type SourceIdentity,
	sameSource,
	sourceLabel,
} from "./source.ts";
import {
	isTarget,
	type PreviewTarget,
	type Target,
	targetLabel,
} from "./targets.ts";

/** The target a preview record stands for: its name on its recorded base. */
export function previewTarget(
	record: Pick<PreviewRecord, "name" | "environment">,
): PreviewTarget {
	return {
		kind: "preview",
		name: record.name,
		environment: record.environment,
	};
}

/**
 * What a deploy is of: a pull request's head, an environment's branch, or
 * a choice made by hand. A deploy and the preview it creates record it.
 * It is not why one attempt was made (a console run's trigger says that):
 * retrying or redeploying by hand keeps the origin of what it repeats.
 */
export type DeployOrigin = "pr" | "branch" | "manual";

/**
 * What each origin needs on a preview's record: a pull request's preview
 * names its number. One made by hand may name a number or a branch, as it
 * was asked. No preview is made for a branch.
 */
export type PreviewOriginated =
	| {
			readonly origin: "pr";
			readonly number: number;
			readonly branch?: string;
	  }
	| {
			readonly origin: "manual";
			readonly number?: number;
			readonly branch?: string;
	  };

/** A preview's fields. */
type PreviewFields = {
	/** The stage name the preview deploys as, such as `pr-42` or `login-redesign`. */
	readonly name: string;
	/** The environment it copies: its base. Fixed for the preview's lifetime. */
	readonly environment: string;
	readonly sha?: string;
	readonly createdAt: string;
	/**
	 * When its application last deployed. Absent until its first deploy
	 * succeeds: the record is written before the preview's own resources are
	 * created, so a preview whose first deploy is still running or failed
	 * exists, is listed, expires, and is removed with its resources.
	 */
	readonly deployedAt?: string;
	/** When it may be reaped: its lifetime after the last deploy, or after it was created until one succeeds. */
	readonly expiresAt: string;
	/** Set when cleanup of the expired preview failed, so the failure is visible on the host. */
	readonly cleanup?: PreviewCleanup;
	/**
	 * What the preview does for each resource its base binds: own an
	 * instance (forked or fresh) or share its base's. Each is decided once,
	 * by the deploy that first needs it, and read by every later deploy.
	 * Empty on a record just created, which has decided nothing yet.
	 */
	readonly resources: readonly PreviewResourceUse[];
	/**
	 * The repository and directory it was made from, written when it is
	 * created and kept by every later write. A console run always names it;
	 * the CLI, which knows no repository, does not, and a console run that
	 * writes the record again adds it. Where it is absent the console holds
	 * it unresolved, never inferred from earlier runs.
	 */
	readonly source?: SourceIdentity;
};

/** A failed removal of an expired preview. */
export type PreviewCleanup = {
	readonly attempts: number;
	readonly failedAt: string;
	readonly error: string;
};

/**
 * A preview: an environment created from another one that expires. The
 * host keeps one record per preview beside the receipts of its deploys, so
 * the preview exists as a thing of its own from its first deploy until it
 * is destroyed, and its base environment can list what hangs off it. It is
 * stored as it is read.
 */
export type PreviewRecord = PreviewFields & PreviewOriginated;

/**
 * The origin facts a deploy writes as a `PreviewOriginated`: a pull
 * request's without a number is written as made by hand, keeping what it
 * named.
 */
export function previewOriginated(fields: {
	readonly origin?: "pr" | "manual" | undefined;
	readonly number?: number | undefined;
	readonly branch?: string | undefined;
}): PreviewOriginated {
	const { origin, number, branch } = fields;
	if (origin === "pr" && number !== undefined)
		return { origin, number, ...(branch ? { branch } : {}) };
	return {
		origin: "manual",
		...(number !== undefined ? { number } : {}),
		...(branch ? { branch } : {}),
	};
}

/** Whether a stored resource decision is in the current shape. */
function isResourceUse(value: unknown): value is PreviewResourceUse {
	if (!value || typeof value !== "object") return false;
	const use = value as Partial<Record<string, unknown>>;
	if (typeof use.kind !== "string" || !isResourceKind(use.kind)) return false;
	if (typeof use.name !== "string") return false;
	if (use.kind !== "database") return use.use === "own" && use.data === "fresh";
	if (use.use === "own") return use.data === "fork" || use.data === "fresh";
	if (use.use !== "share") return false;
	const instance = use.instance as Partial<Record<string, unknown>> | undefined;
	return (
		instance?.kind === use.kind &&
		instance.name === use.name &&
		isTarget(instance.owner) &&
		instance.owner.kind === "environment"
	);
}

const optional = (value: unknown, type: "string" | "number") =>
	value === undefined || typeof value === type;

/** Why a stored preview record is not in the current shape, or undefined when it is. */
function storedPreviewProblem(
	record: Partial<Record<string, unknown>>,
): string | undefined {
	if (typeof record.name !== "string" || typeof record.environment !== "string")
		return "it names no preview and base";
	if (
		typeof record.createdAt !== "string" ||
		typeof record.expiresAt !== "string" ||
		!optional(record.deployedAt, "string") ||
		!optional(record.sha, "string")
	)
		return "its times or commit are not recorded as Telos writes them";
	if (!optional(record.number, "number") || !optional(record.branch, "string"))
		return "its pull request number or branch is not recorded as Telos writes them";
	if (
		record.origin === "pr"
			? record.number === undefined
			: record.origin !== "manual"
	)
		return "its origin is not a pull request's with its number, or one made by hand";
	const cleanup = record.cleanup as
		| Partial<Record<string, unknown>>
		| undefined;
	if (
		cleanup !== undefined &&
		(typeof cleanup?.attempts !== "number" ||
			typeof cleanup.failedAt !== "string" ||
			typeof cleanup.error !== "string")
	)
		return "its failed removal is not recorded as Telos writes it";
	if (!Array.isArray(record.resources))
		return "it records no resource decisions";
	if (!record.resources.every(isResourceUse))
		return "a resource decision is not one Telos writes, or shares an instance that is not an environment's";
	if (record.source !== undefined && !readSourceIdentity(record.source))
		return "its source names no repository";
	return undefined;
}

/**
 * Read a stored preview record; every host reads through here, and writes
 * a record as it is read. A record in any other shape is refused.
 */
export function decodePreviewRecord(stored: unknown): PreviewRecord {
	const record = (stored ?? {}) as Partial<Record<string, unknown>>;
	const problem = storedPreviewProblem(record);
	if (problem)
		throw new Error(
			`The stored record of preview ${String(record.name)} cannot be read: ${problem}. It was written by an earlier Telos; remove the preview and deploy it again.`,
		);
	const { source, ...fields } = record as PreviewRecord;
	const read = source === undefined ? undefined : readSourceIdentity(source);
	return { ...fields, ...(read ? { source: read } : {}) };
}

/**
 * Whether two reads of one preview found the same record: what a host's
 * conditional preview write compares the record it reads with. Equal in
 * any key order.
 */
export function samePreview(
	left: PreviewRecord | undefined,
	right: PreviewRecord | undefined,
): boolean {
	if (!left || !right) return left === right;
	return canonicalJson(left) === canonicalJson(right);
}

/**
 * Where a preview is removed by hand: on its page in Telos Console, for a
 * hosted stage (the CLI refuses those outside a console job), or with
 * `telos destroy`, for a stage that runs on this machine. Undefined where
 * the caller cannot tell which.
 */
export type PreviewRemovalRoute = "console" | "cli";

/**
 * How to remove preview `name` by hand, as a clause: the one way that
 * works where `route` says it runs, or neutral words when unknown. Every
 * message that tells someone to remove a preview says it through here, so
 * none names a command that will refuse.
 */
export function removePreviewAdvice(
	name: string,
	route?: PreviewRemovalRoute,
): string {
	switch (route) {
		case "console":
			return `remove preview ${name} on its page in Telos Console (Remove preview)`;
		case "cli":
			return `remove preview ${name} through the programmatic deployment API`;
		default:
			return `remove preview ${name}`;
	}
}

/**
 * Why `target` cannot deploy as the preview `record` describes, or
 * undefined when it can: a preview's base is fixed for its lifetime, so a
 * deploy that names another base is refused before anything changes. The
 * one check, which the control plane's `stageTarget` and the console's
 * `submit` both make where a target meets the preview's record; each says
 * where its preview is removed (`route`).
 */
export function previewBaseProblem(
	target: Target,
	record: Pick<PreviewRecord, "name" | "environment"> | undefined,
	route?: PreviewRemovalRoute,
): string | undefined {
	if (target.kind !== "preview" || !record) return undefined;
	if (record.name !== target.name || record.environment === target.environment)
		return undefined;
	return `Preview ${target.name} belongs to environment ${record.environment}, not ${target.environment}: a preview's base cannot change. Remove it first (close its pull request, or ${removePreviewAdvice(target.name, route)}), then deploy it again.`;
}

/**
 * Why a deploy of `source` cannot deploy to the preview `record`
 * describes, or undefined when it can: a preview is made from one
 * repository and directory and keeps it, as it keeps its base, so a
 * project pointed at another source does not deploy its pull requests to
 * a preview made from the one before. `recorded` is the preview's source
 * as known (from its record, or in the console from its own deploys on
 * record); undefined when nothing says, which is refused too, rather than
 * guessed. Such a preview is removed when it expires, by hand (`route`),
 * or, when its source is known, when its own pull request closes.
 */
export function previewSourceProblem(
	record: Pick<PreviewRecord, "name" | "environment">,
	recorded: SourceIdentity | undefined,
	source: SourceIdentity,
	route?: PreviewRemovalRoute,
): string | undefined {
	if (recorded && sameSource(recorded, source)) return undefined;
	const made = recorded
		? `was made from ${sourceLabel(recorded)}`
		: "does not record which repository and directory it was made from";
	// Only a known source names the repository where its own pull request is.
	const removed = recorded
		? "when it expires or its own pull request closes"
		: "when it expires";
	return `Preview ${record.name} of ${record.environment} ${made}, so nothing from ${sourceLabel(source)} deploys to it. It is removed ${removed}; to remove it now, ${removePreviewAdvice(record.name, route)}. Then deploy again.`;
}

/**
 * Why a stored preview needs repair, or undefined when its record, the
 * instances it owns, and the instances it is recorded to share agree on its
 * base. A preview whose records disagree may own instances made for
 * another base or share another environment's instance. It is never
 * rewritten: its deploys are refused and removing it is allowed.
 */
export function previewRepairProblem(
	record: PreviewRecord,
	instances: readonly ResourceRecord[],
): string | undefined {
	const others = new Set<string>();
	const named: string[] = [];
	for (const instance of instances) {
		const owner = instance.owner;
		if (
			owner.kind === "preview" &&
			owner.name === record.name &&
			owner.environment !== record.environment
		) {
			others.add(owner.environment);
			named.push(
				`${instance.kind} ${instance.name} (made for ${targetLabel(owner)})`,
			);
		}
	}
	for (const use of record.resources) {
		if (use.use === "own") continue;
		const base = use.instance.owner.name;
		if (base !== record.environment) {
			others.add(base);
			named.push(`${use.kind} ${use.name} (shared from ${base})`);
		}
	}
	if (named.length === 0) return undefined;
	return `Preview ${record.name} is recorded as a preview of ${record.environment}, but ${named.join(", ")} belong${named.length === 1 ? "s" : ""} to ${[...others].sort().join(" and ")}. It is blocked for repair: it cannot deploy until it is removed, and removing it is allowed.`;
}

/**
 * Whether the preview `name` exists: the one definition, which deciding to
 * remove it, removing it, and keeping the inputs that remove it all ask.
 * It exists while:
 *
 * - it has a record, as `getPreview` and `listPreviews` read it: its
 *   stored record, or one read from a receipt left without a record; or
 * - a resource instance is recorded as a preview's under its name, of any
 *   base, though its record is gone: removing the preview removes it
 *   (`previewHeld` in the control plane), so the preview is not gone yet.
 *
 * Runs, a preview's secrets, and its stack state do not either: none is removed by anything
 * but a removal of a preview that exists by this rule, which removes them
 * too. A stored footprint naming the preview does not make it exist by this
 * rule, but it is never ignored: a removal counts the preview present and
 * tears its stack down (`removalSubject` in the control plane), the console
 * lists it under its base so it can be removed by hand, and its footprint
 * stays outstanding until then (`DeploymentFootprint`).
 */
export function previewExists(
	name: string,
	record: Pick<PreviewRecord, "name"> | undefined,
	instances: readonly ResourceRecord[],
): boolean {
	return (
		record?.name === name ||
		instances.some(
			(instance) =>
				instance.owner.kind === "preview" && instance.owner.name === name,
		)
	);
}

/**
 * Why an instance of `kind` `name` cannot be made by hand for the preview
 * `record` (`telos resource create --env <preview>`), or undefined when it
 * can. A preview's instances follow the decision its deploy recorded for
 * each resource (`PreviewResourceUse`), so one made by hand must agree with
 * it: it owns an instance (a fork of its base's with `--fork <base>`, or a
 * fresh one without), never beside a share, and never before any decision
 * is recorded: a preview's instances are made by its deploy, which records
 * the decision first. `forkOf` is the environment `--fork` names.
 */
export function previewInstanceProblem(
	record: Pick<PreviewRecord, "name" | "environment" | "resources">,
	kind: string,
	name: string,
	forkOf: string | undefined,
): string | undefined {
	const preview = targetLabel(previewTarget(record));
	const use = record.resources.find(
		(use) => use.kind === kind && use.name === name,
	);
	if (!use)
		return `${preview} has no decision recorded for ${kind} ${name}: a preview's instances are made by its deploy, which first records whether it shares its base's or owns one. Deploy the preview instead.`;
	if (use.use !== "own")
		return `${preview} is recorded to share ${kind} ${name} of ${targetLabel(use.instance.owner)}, so it has no instance of its own to make. To give it its own, remove the preview and deploy it again with its base's settings asking for one.`;
	if (use.data === "fork" && forkOf !== record.environment)
		return `${preview} is recorded to own a copy of ${record.environment}'s ${kind} ${name}: make it with --fork ${record.environment}.`;
	if (use.data === "fresh" && forkOf !== undefined)
		return `${preview} is recorded to own a fresh, empty ${kind} ${name}: make it without --fork.`;
	return undefined;
}
