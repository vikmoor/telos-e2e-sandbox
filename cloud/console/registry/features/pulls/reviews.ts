import { clock } from "telos/clock";
import {
	CONSOLE_RECORDS_PROJECT,
	CONSOLE_STORES,
	type PreviewTarget,
	pullRequestPreviewName,
	sameSource,
} from "telos/platform";
import { unreadableRecord } from "~registry/domain/execution.ts";
import { github } from "~registry/ports/github/github.port.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import { readDocument } from "../config/documents.ts";
import { deploymentSettingsRevision } from "../config/settings.ts";
import { projectFootprints } from "../deploys/footprints.ts";
import { liveState } from "../deploys/live.ts";
import { appToken, checkName } from "../deploys/reporting.ts";
import { projectSource, requestSource } from "../deploys/sources.ts";
import { listRuns } from "../deploys/store.ts";
import { admitWork } from "../projects/admission.ts";
import { project } from "../projects/projects.ts";
import { previewBase } from "./policy.ts";

/** A person's acceptance of one deployed preview: its run, commit, and the deployment settings it ran with. */
export type Approval = {
	readonly runId: string;
	readonly sha: string;
	/** The preview's deployment-settings revision (its base environment's settings) when approved. */
	readonly settingsRevision: string;
	readonly identity: string;
	readonly at: string;
	/**
	 * Stored before its success check was written on GitHub, and cleared
	 * once it is: while set, the worker's pass writes the check
	 * (`confirmApproval`). A record without it has its check written.
	 */
	readonly unchecked?: true;
};

/**
 * Whether `approval` holds for the preview under review: it is ready, and
 * the approval names its run, its pull request's head commit, and the
 * settings a deploy of it would run with now.
 */
export function approvalHolds(
	approval: Pick<Approval, "runId" | "sha" | "settingsRevision"> | undefined,
	context: {
		readonly ready: boolean;
		readonly run?: { readonly id: string } | undefined;
		readonly pull: { readonly sha: string };
		readonly revision?: string | undefined;
	},
): approval is Pick<Approval, "runId" | "sha" | "settingsRevision"> {
	return (
		!!approval &&
		context.ready &&
		context.run?.id === approval.runId &&
		context.pull.sha === approval.sha &&
		context.revision === approval.settingsRevision
	);
}
const key = (project: string, number: number) => `${project}:${number}`;
/** Remove every approval of `project`'s previews: what forgetting the project removes (`forgetProject`). */
export async function forgetApprovals(project: string): Promise<void> {
	const stage = CONSOLE_STORES.approvals.stage;
	for (const name of await hostPort.secrets.list(
		CONSOLE_RECORDS_PROJECT,
		stage,
	))
		if (name.startsWith(`${project}:`))
			await hostPort.secrets.unset(CONSOLE_RECORDS_PROJECT, stage, name);
}
export async function readApproval(
	project: string,
	number: number,
): Promise<Approval | undefined> {
	const raw = await hostPort.secrets.get(
		CONSOLE_RECORDS_PROJECT,
		CONSOLE_STORES.approvals.stage,
		key(project, number),
	);
	if (!raw) return undefined;
	const approval = JSON.parse(raw) as Partial<Approval>;
	if (typeof approval.settingsRevision !== "string")
		throw unreadableRecord(
			`The approval of ${key(project, number)}`,
			"its settings revision",
		);
	return approval as Approval;
}
export async function reviewContext(name: string, number: number) {
	const found = await project(name);
	const token = await appToken();
	if (!found?.repository || !token)
		throw new Error("Project GitHub repository is unavailable");
	const pull = await github.pullRequest(token, found.repository, number);
	const { config, environments } = await readDocument(name);
	const from = previewBase(environments, pull);
	const runs = await listRuns();
	// Pull request `number` of the project's repository: a run of that number from another source is another pull request's.
	const source = projectSource(found);
	const run = runs.find(
		(r) =>
			r.request.project === name &&
			r.request.source.number === number &&
			!!source &&
			sameSource(requestSource(r.request), source),
	);
	// The preview's settings are its base's: what a deploy now would run with.
	const base =
		from ??
		(run?.request.target.kind === "preview"
			? run.request.target.environment
			: undefined);
	const stage = pullRequestPreviewName(number);
	// With no base known there is no preview to review: no target, no revision, not ready.
	const target: PreviewTarget | undefined = base
		? { kind: "preview", name: stage, environment: base }
		: undefined;
	const revision = target && deploymentSettingsRevision(config, target);
	const current = await hostPort.records.getReceipt(name, stage);
	// Ready only while the run under review is what the preview has live, nothing since may have changed it,
	// and it reaches the databases their records show (no access replaced since it was deployed).
	const state =
		target &&
		liveState(
			runs,
			current,
			target,
			await projectFootprints(name),
			await hostPort.records.listResources(name),
		);
	const live = state?.live;
	const preview = await hostPort.records.getPreview(name, stage);
	const ready =
		!!from &&
		!!target &&
		revision !== undefined &&
		preview?.environment === from &&
		!!run &&
		run.status === "succeeded" &&
		run.request.action === "deploy" &&
		!!preview &&
		new Date(preview.expiresAt).getTime() > clock.timestamp() &&
		!!source &&
		sameSource(requestSource(run.request), source) &&
		run.request.source.sha === pull.sha &&
		run.request.settingsRevision === revision &&
		live?.kind === "run" &&
		live.run.id === run.id &&
		state?.uncertain === undefined &&
		state?.accessProblems.length === 0;
	return {
		found,
		repository: found.repository,
		token,
		pull,
		from,
		revision,
		run,
		ready,
		current,
		/** A deploy of the preview that did not complete: what runs there is uncertain, so it is not ready. */
		uncertain: state?.uncertain,
		/**
		 * The databases whose access the preview's live deploy was given
		 * cannot be vouched for (`accessProblems`: replaced since, its record
		 * not ready, or no record on file), its own instance's or a shared
		 * base instance's: it is not ready until it is deployed again.
		 */
		accessProblems: state?.accessProblems ?? [],
	};
}
export async function approve(
	name: string,
	number: number,
	runId: string,
	sha: string,
	settingsRevision: string,
	identity: string,
): Promise<Approval> {
	// A project being forgotten approves nothing new: its approvals are being removed.
	await admitWork(name);
	const context = await reviewContext(name, number);
	if (!approvalHolds({ runId, sha, settingsRevision }, context))
		throw new Error(
			"The code, settings, or preview changed. Refresh and review the current deployment.",
		);
	const approval: Approval = {
		runId,
		sha,
		settingsRevision,
		identity,
		at: clock.iso(),
	};
	// The record first, so GitHub never shows an approval Telos does not hold. Until its
	// check is written it is `unchecked`, and the worker's pass writes the check if this cannot.
	const pending: Approval = { ...approval, unchecked: true };
	await hostPort.secrets.set(
		CONSOLE_RECORDS_PROJECT,
		CONSOLE_STORES.approvals.stage,
		key(name, number),
		JSON.stringify(pending),
	);
	await confirmApproval(
		name,
		number,
		pending,
		context.repository,
		context.token,
	);
	// A concurrent configuration edit or push must not inherit this approval.
	const after = await reviewContext(name, number);
	if (!approvalHolds(approval, after)) {
		await revoke(name, number, sha, context.repository, context.token);
		throw new Error("The preview changed during approval. Review it again.");
	}
	return approval;
}
/**
 * Write the success check of an approval stored `unchecked`, then clear
 * the mark, unless its record changed meanwhile. If it was revoked
 * meanwhile, the revoke's check may have been written before this one,
 * so the check is set back to required.
 */
export async function confirmApproval(
	name: string,
	number: number,
	approval: Approval,
	repository: string,
	token: string,
): Promise<void> {
	await github.createCheckRun(token, repository, {
		sha: approval.sha,
		name: checkName(name),
		conclusion: "success",
		title: "Preview approved",
		summary: `Approved by ${approval.identity}. Run ${approval.runId}; configuration ${approval.settingsRevision}.`,
	});
	const { unchecked: _unchecked, ...checked } = approval;
	const cleared = await hostPort.secrets.compareAndSet(
		CONSOLE_RECORDS_PROJECT,
		CONSOLE_STORES.approvals.stage,
		key(name, number),
		JSON.stringify(approval),
		JSON.stringify(checked),
	);
	if (!cleared && !(await readApproval(name, number)))
		await revoke(name, number, approval.sha, repository, token);
}
export async function revoke(
	name: string,
	number: number,
	sha: string,
	repository: string,
	token: string,
): Promise<void> {
	await github.createCheckRun(token, repository, {
		sha,
		name: checkName(name),
		status: "in_progress",
		title: "Review required",
		summary:
			"The code, configuration, or deployed preview changed. Review the current preview in Telos.",
	});
	await hostPort.secrets.unset(
		CONSOLE_RECORDS_PROJECT,
		CONSOLE_STORES.approvals.stage,
		key(name, number),
	);
}
/**
 * Revoke the project's approvals before settings change under them: those
 * of previews whose base environment is among `changed`, or every one when
 * `changed` is not given. An approval whose run is no longer on record is
 * revoked either way.
 */
export async function invalidateApprovals(
	name: string,
	changed?: ReadonlySet<string>,
): Promise<void> {
	const found = await project(name);
	const token = await appToken();
	if (!found?.repository || !token) return;
	const runs = changed ? await listRuns() : [];
	for (const pull of await github.pullRequests(token, found.repository)) {
		const approval = await readApproval(name, pull.number);
		if (!approval) continue;
		if (changed) {
			const target = runs.find((run) => run.id === approval.runId)?.request
				.target;
			if (target?.kind === "preview" && !changed.has(target.environment))
				continue;
		}
		await revoke(name, pull.number, pull.sha, found.repository, token);
	}
}
