import { canonicalJson, placedOn, readPlacement } from "./placement.ts";
import type { OperationClaim } from "./resource-claims.ts";
import {
	EXTERNAL_PROVIDER,
	isResourceKind,
	type ResourceRecord,
} from "./resources.ts";
import { isTarget } from "./targets.ts";

/** A stored claim, checked. */
function isClaim(value: unknown): value is OperationClaim {
	if (!value || typeof value !== "object") return false;
	const claim = value as Partial<Record<string, unknown>>;
	return (
		typeof claim.id === "string" &&
		claim.id.length > 0 &&
		typeof claim.at === "string" &&
		(claim.by === "job" || claim.by === "deploy" || claim.by === "cli") &&
		(claim.tookOver === undefined || typeof claim.tookOver === "string")
	);
}

/** Whether `value` is a record of string values, as `details` is. */
function isStringRecord(value: unknown): value is Record<string, string> {
	return (
		!!value &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Object.values(value).every((entry) => typeof entry === "string")
	);
}

/** Why a stored record's state is not one Telos writes, or undefined when it is. */
function stateProblem(
	record: Partial<Record<string, unknown>>,
): string | undefined {
	switch (record.status) {
		case "ready":
			return typeof record.generation === "string"
				? undefined
				: "it is ready but names no access generation";
		case "provisioning":
		case "destroying":
			return isClaim(record.claim)
				? undefined
				: "it is in flight but names no operation claim";
		case "failed":
			return (record.during === "provision" || record.during === "destroy") &&
				typeof record.error === "string"
				? undefined
				: "it failed but does not say what failed and why";
		default:
			return "its status is not one Telos writes";
	}
}

/** Why a stored record is not in the current shape (`ResourceRecord`, stored as it is), or undefined when it is. */
function storedProblem(
	record: Partial<Record<string, unknown>>,
): string | undefined {
	if (typeof record.kind !== "string" || !isResourceKind(record.kind))
		return "it names no resource kind";
	if (typeof record.name !== "string") return "it names no resource";
	if (!isTarget(record.owner)) return "it names no owner";
	if (!readPlacement(record.provider))
		return "it names no provider: its placement must name exactly one, with an object of options";
	if (
		typeof record.createdAt !== "string" ||
		typeof record.updatedAt !== "string"
	)
		return "it has no creation or update time";
	if (record.details !== undefined && !isStringRecord(record.details))
		return "its details are not text";
	if (record.generation !== undefined && typeof record.generation !== "string")
		return "its access generation is not text";
	if (
		record.provisionId !== undefined &&
		typeof record.provisionId !== "string"
	)
		return "its provision identifier is not text";
	const forkOf = record.forkOf as Partial<Record<string, unknown>> | undefined;
	if (
		forkOf !== undefined &&
		!(
			forkOf &&
			record.kind === "database" &&
			forkOf.kind === record.kind &&
			forkOf.name === record.name &&
			isTarget(forkOf.owner) &&
			forkOf.owner.kind === "environment"
		)
	)
		return "its forkOf is not an environment's instance of the resource";
	const problem = stateProblem(record);
	if (problem) return problem;
	const external = placedOn(record.provider, EXTERNAL_PROVIDER);
	switch (record.source) {
		case "external":
			return record.kind === "database" &&
				isTarget(record.owner) &&
				record.owner.kind === "environment" &&
				record.status === "ready" &&
				external &&
				typeof (record.details as { host?: unknown } | undefined)?.host ===
					"string" &&
				forkOf === undefined
				? undefined
				: "an external database is only ever an environment's, ready, on the external provider, never forked, with the host it is on";
		case "telos":
			return external
				? "it is placed on the external provider but is not recorded as an external database (adoptExternalResource)"
				: undefined;
		default:
			return "it does not say who made it";
	}
}

/**
 * Read one stored instance record; every host decodes through it, and
 * checks a record through it before writing it. A record is stored as it
 * is (`ResourceRecord`); one in any other shape is refused.
 */
export function decodeResourceInstance(stored: unknown): ResourceRecord {
	const record = (
		stored && typeof stored === "object" ? stored : {}
	) as Partial<Record<string, unknown>>;
	const problem = storedProblem(record);
	if (problem)
		throw new Error(
			`The stored record of ${String(record.kind)} ${String(record.name)} in ${isTarget(record.owner) ? record.owner.name : "an unknown stage"} cannot be read: ${problem}. It was written by an earlier Telos; remove it and create the resource again.`,
		);
	return stored as ResourceRecord;
}

/** Whether two reads of one instance found the same record, in any key order: what conditional writes compare. */
export function sameRecord(
	left: ResourceRecord | undefined,
	right: ResourceRecord | undefined,
): boolean {
	if (!left || !right) return left === right;
	return canonicalJson(left) === canonicalJson(right);
}
