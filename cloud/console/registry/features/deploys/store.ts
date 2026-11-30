/**
 * The run store: every run on record, newest first, written one
 * conditional change at a time; and its retention, applied once per worker
 * pass (`compactRuns`), which keeps it bounded.
 */
import {
	CONSOLE_RECORDS_PROJECT,
	CONSOLE_STORES,
	type PreviewTarget,
	previewExists,
	type ResourceRecord,
	sourceKey,
	targetStage,
	unresolvedAttempt,
} from "telos/platform";
import { failedBeforeBuild, isActive } from "~registry/domain/execution.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import { parseRuns, type Run } from "./decode.ts";
import { archiveHistory } from "./history.ts";
import { presentRun } from "./reporting.ts";
import { requestSource } from "./sources.ts";

/** How many earlier successful deploys of an environment keep their inputs, so they can be rolled back to. */
export const ROLLBACK_DEPTH = 10;
const STORE = {
	project: CONSOLE_RECORDS_PROJECT,
	...CONSOLE_STORES.runs,
} as const;
export async function listRuns(): Promise<readonly Run[]> {
	return parseRuns(
		await hostPort.secrets.get(STORE.project, STORE.stage, STORE.name),
	);
}
/**
 * Change the runs on record as `change` says, written only if no one else
 * wrote them meanwhile (tried again if they did). Nothing is dropped here:
 * retention is `compactRuns`.
 */
export async function mutate(
	change: (runs: readonly Run[]) => readonly Run[],
): Promise<readonly Run[]> {
	for (let attempt = 0; attempt < 12; attempt++) {
		const raw = await hostPort.secrets.get(
			STORE.project,
			STORE.stage,
			STORE.name,
		);
		const next = change(parseRuns(raw));
		if (
			await hostPort.secrets.compareAndSet(
				STORE.project,
				STORE.stage,
				STORE.name,
				raw,
				JSON.stringify(next),
			)
		)
			return next;
	}
	throw new Error("Deploy history is busy; try again");
}

/**
 * Drop the runs retention no longer needs (`retainedRuns`), archiving each
 * (`archiveHistory`) before it is dropped. Run once per worker pass, so
 * the store may hold more than its bound between passes.
 */
export async function compactRuns(): Promise<void> {
	for (let attempt = 0; attempt < 12; attempt++) {
		const raw = await hostPort.secrets.get(
			STORE.project,
			STORE.stage,
			STORE.name,
		);
		const runs = parseRuns(raw);
		const kept = await retainedRuns(runs);
		if (kept.length === runs.length) return;
		await archiveHistory(
			runs.filter((run) => !kept.includes(run)).map(presentRun),
		);
		if (
			await hostPort.secrets.compareAndSet(
				STORE.project,
				STORE.stage,
				STORE.name,
				raw,
				JSON.stringify(kept),
			)
		)
			return;
	}
	throw new Error("Deploy history is busy; try again");
}

/**
 * Of `runs` (newest first), those the store keeps: the newest 100, active
 * ones, those not yet reported, the inputs that roll an environment back
 * (`ROLLBACK_DEPTH`), remove a live target, a preview while it exists, or
 * an environment's outstanding footprint.
 */
async function retainedRuns(runs: readonly Run[]): Promise<readonly Run[]> {
	// Keep active work even if more than 100 builds are in flight.
	const latest = new Set<string>();
	const retain = new Set<string>();
	/** Runs kept for a preview alone, while it exists: the preview each is kept for. */
	const forPreview = new Map<
		string,
		PreviewTarget & { readonly project: string }
	>();
	const earlier = new Map<string, number>();
	const removed = new Set<string>();
	const previews = new Set<string>();
	for (const run of runs) {
		const target = run.request.target;
		const key = `${run.request.project}/${targetStage(target)}`;
		// Keep the newest request of each preview on each base, from each source, until a
		// removal of it succeeds, whatever became of it: a preview whose first deploy or
		// removal failed still exists, and is removed with the inputs of its own source
		// (`removalInputs` in pulls/removal.ts). One that failed before any build ran
		// changed nothing and is never those inputs, so it keeps nothing out.
		if (target.kind === "preview") {
			const preview = `${key}/${target.environment}`;
			const ofSource = `${preview}/${sourceKey(requestSource(run.request))}`;
			if (removed.has(preview) || failedBeforeBuild(run)) {
				// Older than its last successful removal, or changed nothing.
			} else if (run.status === "succeeded" && run.request.action === "destroy")
				removed.add(preview);
			else if (!previews.has(ofSource)) {
				previews.add(ofSource);
				forPreview.set(run.id, { ...target, project: run.request.project });
			}
		}
		// Keep the latest completed input for each live target, needed for safe teardown.
		if (run.status === "succeeded" && !latest.has(key)) {
			latest.add(key);
			if (run.request.action === "deploy") {
				if (target.kind === "preview")
					forPreview.set(run.id, {
						...target,
						project: run.request.project,
					});
				else retain.add(run.id);
			}
		}
		// Keep the inputs of an environment's recent successful deploys: a rollback runs one of them again.
		if (
			run.status === "succeeded" &&
			run.request.action === "deploy" &&
			target.kind === "environment"
		) {
			const kept = earlier.get(key) ?? 0;
			if (kept <= ROLLBACK_DEPTH) retain.add(run.id);
			earlier.set(key, kept + 1);
		}
	}
	const unpinned = (run: Run, index: number) =>
		index < 100 || retain.has(run.id) || isActive(run) || !run.reported;
	// A run kept for its preview alone is kept while the preview exists (`previewExists`): once
	// it is gone, by whatever means, nothing is removed with its inputs, and a failed attempt at
	// a preview that no longer exists is not pinned for ever. Read only for the runs it decides.
	const gone = await previewsGone(
		runs.flatMap((run, index) => {
			const preview = forPreview.get(run.id);
			return preview && !unpinned(run, index) ? [preview] : [];
		}),
	);
	// The run behind each environment's newest outstanding footprint is kept while it is:
	// removing the environment (Destroy environment) runs with its inputs. Read only for the runs it decides.
	const exits = await environmentRemovalRuns(
		runs.filter((run, index) => !unpinned(run, index)),
	);
	return runs.filter((run, index) => {
		if (unpinned(run, index) || exits.has(run.id)) return true;
		const preview = forPreview.get(run.id);
		return (
			preview !== undefined && !gone.has(`${preview.project}/${preview.name}`)
		);
	});
}
/**
 * Of `runs`, the ids of those whose attempt is the newest footprint still
 * outstanding at its environment (`unresolvedAttempt`): what removing an
 * environment no deploy completed after runs with (Destroy environment),
 * as long as that footprint is stored.
 */
async function environmentRemovalRuns(
	runs: readonly Run[],
): Promise<ReadonlySet<string>> {
	const ids = new Set(runs.map((run) => run.id));
	const kept = new Set<string>();
	for (const project of new Set(runs.map((run) => run.request.project))) {
		const [footprints, receipts] = await Promise.all([
			hostPort.records.listFootprints(project),
			hostPort.records.listReceipts(project),
		]);
		const stages = new Set<string>();
		// A preview's are kept by the rule above, for as long as it exists.
		for (const { target } of footprints) {
			if (target.kind !== "environment") continue;
			const stage = targetStage(target);
			if (stages.has(stage)) continue;
			stages.add(stage);
			const newest = unresolvedAttempt(
				target,
				footprints,
				receipts.find((receipt) => receipt.stage === stage),
			);
			if (newest && ids.has(newest.attempt)) kept.add(newest.attempt);
		}
	}
	return kept;
}
/** Of `previews`, those that no longer exist (`previewExists`), as `project/name`. */
async function previewsGone(
	previews: readonly (PreviewTarget & { readonly project: string })[],
): Promise<ReadonlySet<string>> {
	const gone = new Set<string>();
	const checked = new Set<string>();
	const instances = new Map<string, readonly ResourceRecord[]>();
	for (const { project, name } of previews) {
		const key = `${project}/${name}`;
		if (checked.has(key)) continue;
		checked.add(key);
		const record = await hostPort.records.getPreview(project, name);
		if (!record && !instances.has(project))
			instances.set(project, await hostPort.records.listResources(project));
		if (!previewExists(name, record, instances.get(project) ?? []))
			gone.add(key);
	}
	return gone;
}
/**
 * Remove every run of `project` not in flight from the run store, without
 * archiving it (`forgetProject`), so a project made again under the name
 * inherits no run of this one.
 */
export async function forgetProjectRuns(project: string): Promise<void> {
	await mutate((runs) =>
		runs.filter((run) => run.request.project !== project || isActive(run)),
	);
}

export async function update(
	id: string,
	change: (run: Run) => Run,
): Promise<Run> {
	const runs = await mutate((all) =>
		all.map((run) => (run.id === id ? change(run) : run)),
	);
	const found = runs.find((run) => run.id === id);
	if (!found) throw new Error(`Missing run ${id}`);
	return found;
}
