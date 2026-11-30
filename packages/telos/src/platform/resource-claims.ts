import type { Host } from "./host.ts";
import {
	instanceStage,
	type ResourceInstanceRef,
	type ResourceRecord,
	type ResourceState,
} from "./resources.ts";
import { targetStage } from "./targets.ts";

/** What starts an operation on an instance: a console resource job, a deploy (a preview's own instances), or the CLI run by hand. */
export type ClaimSource = "job" | "deploy" | "cli";

/**
 * The operation an in-flight instance belongs to. Provisioning or removing
 * an instance first writes its record into `provisioning` or `destroying`
 * with its claim, conditionally on the record it checked; every later write
 * of that operation (to `ready`, to `failed`, the final delete) is
 * conditional on the record still carrying the same claim. So from its
 * first write to its last, one operation owns the instance, and one that
 * finds its claim gone stops without writing (`SupersededError`).
 *
 * A job's claim id is its job id, so a job run again resumes its own work.
 * Another operation starts on an in-flight instance only by taking it over
 * explicitly (`TakeOver`).
 */
export type OperationClaim = {
	readonly id: string;
	/** When the claim was made. Never a reason to take it over on its own. */
	readonly at: string;
	readonly by: ClaimSource;
	/** When this operation took over another's work in flight: that claim's id. */
	readonly tookOver?: string;
};

/** A new claim for an operation started now. */
export function newClaim(
	by: ClaimSource,
	id: string = crypto.randomUUID(),
	now: Date = new Date(),
): OperationClaim {
	return { id, at: now.toISOString(), by };
}

/** The claim of an instance's work in flight, or undefined when nothing is in flight. */
export function claimOf(state: ResourceState): OperationClaim | undefined {
	return state.status === "provisioning" || state.status === "destroying"
		? state.claim
		: undefined;
}

/** Whether the instance is in flight under `claim` (by its id). */
export function holdsClaim(
	state: ResourceState,
	claim: OperationClaim,
): boolean {
	return claimOf(state)?.id === claim.id;
}

/** Who holds an in-flight claim, in words. */
export function claimLabel(held: OperationClaim): string {
	const who =
		held.by === "job"
			? `console resource job ${held.id}`
			: held.by === "deploy"
				? `a deploy (claim ${held.id})`
				: `a telos resource command run by hand (claim ${held.id})`;
	return `${who}, since ${held.at}`;
}

/**
 * Whether an operation may take over another's work in flight: never by
 * default, and never by age alone. `how` is for the refusal.
 */
export type TakeOver = {
	readonly allows: (held: OperationClaim) => boolean | Promise<boolean>;
	readonly how: string;
};

export const NO_TAKE_OVER: TakeOver = {
	allows: () => false,
	how: "Wait for it to finish.",
};

/**
 * The claim an operation goes ahead with on an instance in state
 * `existing`: its own when nothing else is in flight, or one naming what it
 * took over when `takeOver` allows; otherwise a refusal.
 */
export async function claimToStart(
	ref: ResourceInstanceRef,
	existing: ResourceState | undefined,
	claim: OperationClaim,
	takeOver: TakeOver,
): Promise<OperationClaim> {
	const held = existing && claimOf(existing);
	if (held === undefined) return claim;
	if (held.id === claim.id) return claim;
	if (await takeOver.allows(held)) return { ...claim, tookOver: held.id };
	const doing =
		existing?.status === "destroying" ? "being deleted" : "being provisioned";
	throw new Error(
		`${ref.kind} ${ref.name} in ${targetStage(ref.owner)} is ${doing} by ${claimLabel(held)}. ${takeOver.how}`,
	);
}

/** Thrown by an operation whose claim on an instance was taken over while it worked: it wrote nothing more. */
export class SupersededError extends Error {
	constructor(
		ref: ResourceInstanceRef,
		claim: OperationClaim,
		cause?: unknown,
	) {
		super(
			`${ref.kind} ${ref.name} in ${targetStage(ref.owner)} was taken over by another operation while this one (claim ${claim.id}) worked on it; this one wrote nothing more.${cause instanceof Error ? ` It had failed: ${cause.message}` : ""}`,
		);
	}
}

/**
 * Store `next` only while the record on file is still in flight under
 * `claim`; false, with nothing written, when the claim is gone.
 */
export async function putIfClaimed(
	host: Host,
	project: string,
	next: ResourceRecord,
	claim: OperationClaim,
): Promise<boolean> {
	for (let attempt = 0; attempt < 3; attempt++) {
		const current = await host.records.getResource(
			project,
			instanceStage(next),
			next.kind,
			next.name,
		);
		if (!current || !holdsClaim(current, claim)) return false;
		if (await host.records.putResourceIfUnchanged(project, next, current))
			return true;
	}
	return false;
}

/** Delete the record of `ref` only while it is still in flight under `claim`; false, with nothing removed, when the claim is gone. Returns the record deleted. */
export async function deleteIfClaimed(
	host: Host,
	project: string,
	ref: ResourceInstanceRef,
	claim: OperationClaim,
): Promise<ResourceRecord | undefined> {
	for (let attempt = 0; attempt < 3; attempt++) {
		const current = await host.records.getResource(
			project,
			targetStage(ref.owner),
			ref.kind,
			ref.name,
		);
		if (!current || !holdsClaim(current, claim)) return undefined;
		if (await host.records.deleteResourceIfUnchanged(project, current))
			return current;
	}
	return undefined;
}

/** What the CLI run by hand may take over: anything when told to (`--take-over`), else nothing. */
export function cliTakeOver(told: boolean): TakeOver {
	return {
		allows: () => told,
		how: "If that work has stopped (its process is gone), take it over with --take-over.",
	};
}
