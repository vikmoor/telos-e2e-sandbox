import { useCallback, useEffect, useState } from "react";
import { registry } from "~telos/browser";
import { visibleTimeout } from "../../live.ts";
import { isUnauthorized, messageOf, signOut } from "../../session.ts";
import { announceChanged } from "../../settingsEdits.ts";
import { usePageToast } from "../../ui.tsx";
import { kickWorker } from "../resources/kickWorker.ts";
import type { Resource } from "../resources/status.ts";

/**
 * What the canvas does to its databases outside their dialogs: follow work
 * in flight until it ends, retry a failed create, and end a job that will
 * not end on its own.
 */
export function useResourceActions({
	project,
	environment,
	working,
	reload,
	stillHere = async () => true,
}: {
	readonly project: string;
	readonly environment: string;
	/** Whether the database is still here, read afresh; false when it went (handled quietly). */
	readonly stillHere?: (name: string) => Promise<boolean>;
	/** Work is queued or running on some database here. */
	readonly working: boolean;
	/** Read the environment again. */
	readonly reload: () => void;
}) {
	const toast = usePageToast();
	const [retrying, setRetrying] = useState<string | null>(null);
	// Creating or deleting takes a minute or more; follow it without asking the person to refresh.
	const [tick, setTick] = useState(0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: each look, once done, schedules the next
	useEffect(() => {
		if (!working) return;
		let live = true;
		// Not while nobody can see the page: the next look waits until it is seen again.
		const cancel = visibleTimeout(() => {
			// Nudge the worker first so the reload has something new to show; do not wait long for it.
			void Promise.race([
				kickWorker(),
				new Promise<void>((resolve) => setTimeout(resolve, 4000)),
			]).then(() => {
				if (!live) return;
				reload();
				setTick((n) => n + 1);
			});
		}, 5000);
		return () => {
			live = false;
			cancel();
		};
	}, [working, tick, reload]);

	/** Show what changed at once; when work was queued, ask the worker to start it now. */
	const changed = useCallback(
		(queued: boolean) => {
			reload();
			announceChanged(project, environment);
			window.dispatchEvent(new Event("telos:environments-changed"));
			if (queued) void kickWorker().then(reload);
		},
		[reload, project, environment],
	);

	const retry = async (resource: Resource) => {
		setRetrying(resource.name);
		try {
			if (!(await stillHere(resource.name))) return;
			await registry.createInstance({
				project,
				environment,
				kind: resource.kind,
				name: resource.name,
			});
			toast(`Creating ${resource.name} again`);
			changed(true);
		} catch (failure) {
			if (isUnauthorized(failure)) void signOut();
			toast(messageOf(failure), true);
		} finally {
			setRetrying(null);
		}
	};
	// An operator's end of a job in flight that will not end on its own: cancel one that has
	// asked for no build, or mark as failed one whose build cannot be found.
	const endJob = async (id: string, name = "it") => {
		try {
			if (name !== "it" && !(await stillHere(name))) return;
			const { act, job } = await registry.failResourceJob({ project, id });
			toast(
				act !== "cancelled"
					? `Marked ${name}'s job as failed.`
					: job.action === "create" || job.action === "adopt"
						? `Cancelled creating ${name}. Nothing was built.`
						: job.action === "destroy" || job.action === "forget"
							? `Kept ${name}: its delete was cancelled.`
							: `Cancelled ${name}'s waiting job.`,
			);
			changed(true);
		} catch (failure) {
			if (isUnauthorized(failure)) void signOut();
			toast(messageOf(failure), true);
		}
	};
	return { retrying, retry, endJob, changed };
}
