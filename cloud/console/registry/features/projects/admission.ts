import { ApiError } from "telos/api";
import { forgettingProblem, isForgetting, readProjects } from "telos/platform";
import { hostPort } from "~registry/ports/host/host.port.ts";

/**
 * Why no new work can be admitted for a project now, or undefined when it
 * can: its index entry is being forgotten (`ProjectLifecycle`). A project
 * with no entry, or an active one, admits work.
 */
export async function workProblem(
	project: string,
): Promise<string | undefined> {
	const record = (await readProjects(hostPort)).find(
		(candidate) => candidate.name === project,
	);
	return isForgetting(record) ? forgettingProblem(project) : undefined;
}

/**
 * Refuse new work for a project being forgotten: the one check every
 * admission makes before it writes (a deploy run's `submit`, a resource
 * job's `enqueueResourceJob` and `enqueueExternalJob`, a settings save's
 * `saveSettings`, a requirements reading asked for by hand, a preview
 * approval, ending a rollback, and pointing the project at a source).
 * Thrown as a conflict (409) with the reason, so a request refused here
 * answers with it wherever in the request it is reached.
 */
export async function admitWork(project: string): Promise<void> {
	const problem = await workProblem(project);
	if (problem) throw ApiError.conflict(problem);
}
