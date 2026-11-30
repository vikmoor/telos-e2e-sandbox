import { targetStage } from "telos/platform";
import { isActive } from "~registry/domain/execution.ts";
import type { Run } from "./runs.ts";

/**
 * Why a run cannot be retried, or undefined when it can. The one rule, which
 * the retry route enforces and the deploy list shows (`retryable`):
 *
 * - It has finished.
 * - It is the newest run of its target (by stage name, as a preview's name
 *   is one target whatever its base) that the console has on record. A
 *   retry repeats the latest attempt; it never makes an earlier state live
 *   again. An earlier successful deploy of an environment is made live
 *   again by rolling back to it, which is marked and pauses deploys on
 *   push; a preview follows its pull request, deployed again with Request
 *   preview.
 * - A removal is retried only when it failed: one that succeeded removed
 *   what it was for.
 *
 * `kind` says which: `running` for one that has not finished, `superseded`
 * otherwise.
 */
export type RetryRefusal = {
	readonly kind: "running" | "superseded";
	readonly message: string;
};

/** See `RetryRefusal`. `runs` are those on record, newest first. */
export function retryRefusal(
	runs: readonly Run[],
	run: Run,
): RetryRefusal | undefined {
	if (isActive(run))
		return { kind: "running", message: "That deploy has not finished." };
	const { request } = run;
	const { target } = request;
	const newest = runs.find(
		(other) =>
			other.request.project === request.project &&
			targetStage(other.request.target) === targetStage(target),
	);
	if (request.action === "destroy") {
		if (run.status !== "failed" || newest?.id !== run.id)
			return {
				kind: "superseded",
				message:
					"Only the latest failed cleanup can be retried. Refresh this preview.",
			};
		return undefined;
	}
	if (newest?.id === run.id) return undefined;
	const label =
		target.kind === "preview" ? `preview ${target.name}` : target.name;
	const latest = `A newer attempt for ${label} is on record, and a retry repeats only the latest attempt: it never makes an earlier deploy live again.`;
	if (target.kind === "preview")
		return {
			kind: "superseded",
			message: `${latest} To deploy the pull request again, use Request preview on its page.`,
		};
	return {
		kind: "superseded",
		message:
			run.status === "succeeded"
				? `${latest} To make this deploy live again, roll back to it (Roll back to this), which pauses deploys on push until resumed.`
				: `${latest} Deploy ${target.name} again instead.`,
	};
}
