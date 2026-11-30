import {
	type AccessDrift,
	accessDrift,
	type DeploymentFootprint,
	type ResourceRecord,
	type Target,
	targetStage,
	unresolvedAttempt,
} from "telos/platform";
import type { Run } from "./runs.ts";

/**
 * What is running on a target now: the live deploy. The one definition of
 * it, which rollback and review both read.
 *
 * - `run`: the newest successful run of the target, which deployed (not
 *   destroyed) and wrote the target's current receipt.
 * - `receipt`: the target's current receipt was written by no run the
 *   console has on record as its newest success: a deploy made with the
 *   CLI, or one made after the newest console run removed the target. It
 *   is live, but there is no run, request, or settings revision behind it.
 *
 * No receipt means nothing is live: never deployed, or removed.
 */
export type LiveDeploy<R> =
	| { readonly kind: "run"; readonly run: Run; readonly receipt: R }
	| { readonly kind: "receipt"; readonly receipt: R };

/**
 * The live deploy of `target`, from the runs on record (newest first, as
 * kept) and the target's current receipt, or undefined when nothing is
 * live. The newest successful run of the target is live when it deployed
 * and the receipt names it; when it removed the target, or the receipt
 * names another run or none, the receipt alone is live.
 */
export function liveDeploy<
	R extends { readonly application: string; readonly runId?: string },
>(
	runs: readonly Run[],
	receipt: R | undefined,
	target: Target,
): LiveDeploy<R> | undefined {
	if (!receipt) return undefined;
	const newest = runs.find(
		(run) =>
			run.status === "succeeded" &&
			run.request.project === receipt.application &&
			targetStage(run.request.target) === targetStage(target),
	);
	return newest &&
		newest.request.action === "deploy" &&
		newest.id === receipt.runId
		? { kind: "run", run: newest, receipt }
		: { kind: "receipt", receipt };
}

/** A receipt's databases as `accessDrift` reads them. */
type ReceiptAccess = Parameters<typeof accessDrift>[0];

/**
 * The databases of the deploy `receipt` describes whose access the
 * project's records cannot vouch for (`accessDrift` says anything but
 * `current`). Each blocks approving a preview there and shows as a
 * problem until the target is deployed again:
 *
 * - `earlier`: changed after the deploy (an external database's
 *   connection URL replaced, or a managed instance provisioned again). The
 *   application keeps the access it was given until the target is
 *   deployed again, which nothing does by itself, so what the instance's
 *   record shows (its host) is not what the application reaches.
 * - `uncertain`: the record is no longer ready (provisioned again and
 *   failed, or in flight), so it cannot say what the application reaches.
 * - `unknown`: the instance the deploy used has no record on file.
 */
export function accessProblems(
	receipt: ReceiptAccess | undefined,
	instances: readonly ResourceRecord[],
): readonly AccessDrift[] {
	return receipt
		? accessDrift(receipt, instances).filter(
				(entry) => entry.access !== "current",
			)
		: [];
}

/**
 * The live deploy of `target` and whether it is known to be what runs
 * there: `liveDeploy`, and the outstanding footprint (`unresolvedAttempt`)
 * of a deploy of the target that did not complete after its current
 * receipt, or of a removal of it that did not complete (a footprint
 * marked `removal`), when there is one. While
 * `uncertain` is set, what the receipt says may not be what is running:
 * the deploy that did not complete may have changed some of it, or the
 * removal taken some of it down. A deploy of the target that completes (a
 * rollback included) resolves it, and so does a removal that completes.
 *
 * And, from the project's `instances`, the databases the live deploy uses
 * an access the records cannot vouch for (`accessProblems`): it is what
 * runs there, but it may reach a database other than the one its record
 * now shows, until it is deployed again.
 */
export function liveState<
	R extends ReceiptAccess & {
		readonly application: string;
		readonly stage: string;
		readonly deployedAt: string;
		readonly runId?: string;
	},
>(
	runs: readonly Run[],
	receipt: R | undefined,
	target: Target,
	footprints: readonly DeploymentFootprint[],
	instances: readonly ResourceRecord[],
): {
	readonly live: LiveDeploy<R> | undefined;
	readonly uncertain: DeploymentFootprint | undefined;
	readonly accessProblems: readonly AccessDrift[];
} {
	return {
		live: liveDeploy(runs, receipt, target),
		uncertain: unresolvedAttempt(target, footprints, receipt),
		accessProblems: accessProblems(receipt, instances),
	};
}
