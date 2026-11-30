/** How a run is shown: to the console's browser, and on its pull request in GitHub. */
import { stripVTControlCharacters } from "node:util";
import { type DeployOrigin, type Target, targetStage } from "telos/platform";
import { currentWorkspaceId } from "~registry/access/workspace-context.ts";
import { presentExecution, RECOVERY_NOTE } from "~registry/domain/execution.ts";
import { controlStore } from "~registry/ports/control/control.port.ts";
import { github } from "~registry/ports/github/github.port.ts";
import { officialGitHubApp } from "../connections/github.api.ts";
import { githubStore } from "../connections/store.ts";
import type { Run, RunPhase } from "./decode.ts";
import type { DeployAction, DeployStatus } from "./requests.ts";
import { type DeploySummary, urlOf } from "./summary.ts";
import type { Trigger } from "./triggers.ts";

/** The console's view of one run: credentials and the configuration snapshot stay in storage. */
export type Deploy = {
	readonly kind: "run";
	readonly id: string;
	readonly project: string;
	readonly origin: DeployOrigin;
	readonly action: DeployAction;
	/** The environment or preview deployed. */
	readonly target: Target;
	readonly status: DeployStatus;
	readonly phase?: RunPhase;
	readonly createdAt: string;
	readonly startedAt?: string;
	readonly finishedAt?: string;
	readonly repository?: string;
	readonly directory?: string;
	readonly sha?: string;
	readonly branch?: string;
	readonly number?: number;
	readonly buildId?: string;
	readonly logsUrl?: string;
	/** Why it failed, or while it runs, why its start is being recovered, or why its build's status cannot be read and since when. */
	readonly error?: string;
	/**
	 * Running, or failed, without a build on record: when it asked the
	 * executor for one, which may exist. While it runs, its build is being
	 * looked for; failed, it may have built.
	 */
	readonly startRequestedAt?: string;
	/** An operator marked it as failed while its build could not be found (`failRunByOperator`). */
	readonly forced?: true;
	readonly url?: string;
	readonly receipt?: DeploySummary;
	readonly settingsRevision?: string;
	/** The earlier deploy this one made live again. */
	readonly rollbackOf?: string;
	/**
	 * Why it was made, as its run recorded it. Archived with it, so an
	 * automatic deploy compacted out of the run store is still known as
	 * requested (`automaticTrigger`).
	 */
	readonly trigger?: Trigger;
};
export function presentRun(run: Run): Deploy {
	const receipt = run.status === "succeeded" ? run.receipt : undefined;
	const url = urlOf(receipt);
	const { request } = run;
	const { installationId: _installationId, ...source } = request.source;
	const state = presentExecution(run, RECOVERY_NOTE);
	return {
		kind: "run",
		id: run.id,
		project: request.project,
		action: request.action,
		target: request.target,
		origin: request.origin,
		createdAt: run.createdAt,
		...state,
		...(state.error ? { error: stripVTControlCharacters(state.error) } : {}),
		...("phase" in run && run.phase ? { phase: run.phase } : {}),
		...source,
		settingsRevision: request.settingsRevision,
		...(receipt ? { receipt } : {}),
		...(request.rollback ? { rollbackOf: request.rollback.of } : {}),
		...(url ? { url } : {}),
		trigger: run.trigger,
	};
}
export const checkName = (project: string) => `Telos / ${project}`;
export const commentMarker = (project: string) =>
	`<!-- telos-preview:${project} -->`;
export async function appToken(
	installationId?: number,
): Promise<string | undefined> {
	const official = officialGitHubApp();
	if (official) {
		const installation =
			installationId ??
			(
				await controlStore.getGitHubInstallationForWorkspace(
					currentWorkspaceId(),
				)
			)?.installationId;
		if (installation)
			return github.installationToken(
				{ id: official.id, pem: official.pem },
				installation,
			);
	}
	const connection = await githubStore.usable();
	if (!connection) return undefined;
	const { app, installation: installed } = connection.credential;
	const installation = installationId ?? installed?.id;
	if (!installation) return undefined;
	return github.installationToken({ id: app.id, pem: app.pem }, installation);
}
export async function report(run: Run): Promise<void> {
	const view = presentRun(run);
	if (!view.number || !view.repository) return;
	const token = await appToken(run.request.source.installationId);
	if (!token) throw new Error("GitHub unavailable");
	const stage = targetStage(run.request.target);
	// Deployment checks remain pending until a person approves this exact result in Telos.
	await github.upsertComment(
		token,
		view.repository,
		view.number,
		commentMarker(view.project),
		view.action === "destroy"
			? `Preview ${stage}: ${run.status}.`
			: `Preview ${stage}: ${run.status}. ${view.url ?? view.error ?? ""}\nCommit: ${view.sha}. Review and approve in Telos.`,
	);
}
