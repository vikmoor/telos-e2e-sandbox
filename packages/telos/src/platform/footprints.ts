import type { HostRecords } from "./host.ts";
import { isResourceKind, type ResourceInstanceRef } from "./resources.ts";
import { isTarget, type Target, targetStage } from "./targets.ts";

/**
 * What one deploy or removal attempt may leave behind, written before it
 * changes any infrastructure: its target and the resource instances its
 * services will be (or were) given. A receipt says what a completed deploy
 * put up; a footprint says what an attempt that has not completed may
 * have. Until it is discarded, the instances it names count as used
 * (`instanceConsumers`) and what runs at the target is uncertain
 * (`unresolvedAttempt`); a preview it names counts as present for removal.
 * It is only ever discarded by a later deploy of its target that completes,
 * or by a removal of its target that tears the target's stack down and
 * completes: never by age, and never because other records of the target
 * are missing. Whole-stage providers (`local`) write none.
 */
export type DeploymentFootprint = {
	readonly target: Target;
	/** The attempt: a console run's id, or an id the attempt made for itself. */
	readonly attempt: string;
	/** When it was written: before any of the application's infrastructure changed. */
	readonly at: string;
	/** Every instance the attempt hands the application (or, for a removal, the target held), in the order its databases are declared. */
	readonly instances: readonly ResourceInstanceRef[];
	/** Written by a removal of the target (`destroyStage`), not a deploy. */
	readonly removal?: true;
};

/**
 * Read one stored footprint, at every host: the one reader, so no host
 * trusts a stored shape. One whose target, attempt, time, or instances
 * cannot be read is reported (thrown, naming `where`), never dropped: what
 * it protects cannot be told.
 */
export function decodeFootprint(
	stored: unknown,
	where: string,
): DeploymentFootprint {
	const record = (
		stored && typeof stored === "object" ? stored : {}
	) as Partial<Record<string, unknown>>;
	const unreadable = (what: string) =>
		new Error(
			`The deployment footprint at ${where} cannot be read (${what}). What it protects cannot be told, so it is not ignored: repair or remove it by hand.`,
		);
	if (!isTarget(record.target)) throw unreadable("its target");
	if (typeof record.attempt !== "string" || typeof record.at !== "string")
		throw unreadable("its attempt or time");
	const instances = record.instances;
	if (!Array.isArray(instances) || !instances.every(isInstanceRef))
		throw unreadable("the instances it names");
	return {
		target: record.target,
		attempt: record.attempt,
		at: record.at,
		instances: instances.map((instance) => ({
			kind: instance.kind,
			name: instance.name,
			owner: instance.owner,
		})),
		...(record.removal === true ? { removal: true as const } : {}),
	};
}

function isInstanceRef(value: unknown): value is ResourceInstanceRef {
	if (!value || typeof value !== "object") return false;
	const ref = value as Partial<Record<string, unknown>>;
	return (
		typeof ref.kind === "string" &&
		isResourceKind(ref.kind) &&
		typeof ref.name === "string" &&
		isTarget(ref.owner)
	);
}

/** What a footprint is judged against: a stage's current receipt. */
type ReceiptMark = {
	readonly stage: string;
	readonly deployedAt: string;
	readonly runId?: string;
};

/**
 * Whether a footprint is still unresolved against its stage's current
 * receipt: it is, unless that receipt is its own attempt's or strictly
 * later than it. Both times are workers' clocks, which agree to within the
 * gap between two attempts of a project, which never overlap.
 */
export function footprintOutstanding(
	footprint: DeploymentFootprint,
	receipts: readonly ReceiptMark[],
): boolean {
	const receipt = receipts.find(
		(candidate) => candidate.stage === targetStage(footprint.target),
	);
	if (!receipt) return true;
	if (receipt.runId === footprint.attempt) return false;
	return receipt.deployedAt <= footprint.at;
}

/**
 * The footprints still outstanding: those unresolved against the stages'
 * current receipts (`footprintOutstanding`). Nothing else resolves one,
 * however little else of its target is left: a stored footprint is only
 * ever discarded by a later deploy of its target that completes, or a
 * removal of its target that tears its stack down and completes
 * (`retireFootprints`). The one place that decides which stored footprints
 * count.
 */
export function outstandingFootprints(
	footprints: readonly DeploymentFootprint[],
	receipts: readonly ReceiptMark[],
): readonly DeploymentFootprint[] {
	return footprints.filter((footprint) =>
		footprintOutstanding(footprint, receipts),
	);
}

/**
 * The one derived fact of whether what runs at `target` is known: the
 * newest footprint of its stage that is still outstanding, when there is
 * one. While there is, a deploy of the target did not complete after its
 * current receipt (or there is none), or a removal of it did not, so what
 * is running there may not be what the receipt says: the live state is
 * uncertain. Undefined when the receipt is the whole truth. `footprints`
 * are those `outstandingFootprints` counts.
 */
export function unresolvedAttempt(
	target: Target,
	footprints: readonly DeploymentFootprint[],
	receipt: ReceiptMark | undefined,
): DeploymentFootprint | undefined {
	const stage = targetStage(target);
	return footprints
		.filter(
			(footprint) =>
				targetStage(footprint.target) === stage &&
				footprintOutstanding(footprint, receipt ? [receipt] : []),
		)
		.sort((a, b) => b.at.localeCompare(a.at))[0];
}

/**
 * Remove the footprints of `stage` written at or before `through`: those a
 * completed deploy (whose attempt began at `through`) or a completed
 * teardown resolves. A later attempt's is kept. The one rule for retiring
 * footprints, which the control plane applies as a deploy or teardown
 * completes.
 */
export async function retireFootprints(
	records: Pick<HostRecords, "listFootprints" | "deleteFootprint">,
	project: string,
	stage: string,
	through: string,
): Promise<void> {
	for (const footprint of await records.listFootprints(project))
		if (targetStage(footprint.target) === stage && footprint.at <= through)
			await records.deleteFootprint(project, stage, footprint.attempt);
}

/** Why `footprint` leaves its target uncertain, and how that is resolved, for a problem shown on it. */
export function unresolvedAttemptProblem(
	footprint: DeploymentFootprint,
): string {
	const stage = targetStage(footprint.target);
	if (footprint.removal)
		return `A removal of ${stage} (${footprint.attempt}, started ${footprint.at}) did not complete: what is still running there is uncertain, and every resource it used is kept. Remove ${stage} again, or deploy it again successfully.`;
	return `A deploy of ${stage} (${footprint.attempt}, started ${footprint.at}) did not complete: what is running there now is uncertain, and every resource it may use is kept. Deploy ${stage} again successfully, or remove it.`;
}
