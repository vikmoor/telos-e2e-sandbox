import { registry } from "~telos/browser";

let kicking: Promise<void> | null = null;
/**
 * Ask the workspace's worker to run now rather than on its next minute, so
 * queued work starts and finished work is noticed sooner. Calls never
 * overlap, and a failure only means waiting for the worker's own schedule.
 */
export function kickWorker(): Promise<void> {
	kicking ??= registry
		.syncWorkspace()
		.then(
			() => undefined,
			() => undefined,
		)
		.finally(() => {
			kicking = null;
		});
	return kicking;
}
