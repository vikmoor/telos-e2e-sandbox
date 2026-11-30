/**
 * A run's life: requested (`enqueue`, `submit`) and admitted, claimed and
 * started by the worker (`refreshRuns`) with what it is given to run
 * (`deploySnapshot`, `commandFor`), tracked to its build's end, and
 * reported.
 */

import { randomBytes } from "node:crypto";
import type { ApplicationCatalog } from "@telos/compiler";
import { clock } from "telos/clock";
import {
	type ConfigDocument,
	type ConsoleDeploySnapshot,
	type EnvironmentTarget,
	type PreviewRecord,
	type PreviewTarget,
	previewBaseProblem,
	previewRepairProblem,
	previewSourceProblem,
	type SourceIdentity,
	type StoredConfigDocument,
	sameRepository,
	sameSource,
	sourceLabel,
	type Target,
	targetEnvironment,
	targetStage,
} from "telos/platform";
import { startBuild, trackBuild } from "~registry/domain/builds.ts";
import {
	answered,
	begin,
	endByOperator,
	OPERATOR_RELEASE,
	requestStart,
	searched,
	startFailed,
	succeeded,
	unrecordedStart,
} from "~registry/domain/execution.ts";
import type { StartInput } from "~registry/ports/executor/executor.port.ts";
import { github } from "~registry/ports/github/github.port.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import { readDocument } from "../config/documents.ts";
import {
	currentDocument,
	deploymentSettingsRevision,
	documentRevision,
	hostedProblems,
} from "../config/settings.ts";
import { admitWork } from "../projects/admission.ts";
import { project } from "../projects/projects.ts";
import { readApproval, revoke } from "../pulls/reviews.ts";
import { projectsWithActiveResourceJobs } from "../resources/jobs.ts";
import { deploymentProblems } from "../resources/readiness.ts";
import {
	inspectionCatalog,
	requestInspection,
} from "../resources/requirements.ts";
import { type Run, type RunPhase, runFields } from "./decode.ts";
import { appToken, report } from "./reporting.ts";
import {
	type AutomaticKey,
	type BranchDeploy,
	type DeployRequest,
	type PullDeploy,
	pullRun,
	pushRun,
	type Submission,
	triggerProblem,
} from "./requests.ts";
import {
	type PreviewSource,
	previewSource,
	projectSource,
	requestSource,
} from "./sources.ts";
import { listRuns, mutate, update } from "./store.ts";
import { summarize } from "./summary.ts";
import { deliveryKey, type Trigger } from "./triggers.ts";

/**
 * The frozen settings in today's shape. A document frozen in an earlier
 * shape is upgraded; one that places whole kinds needs the application's
 * declared names, and is undefined without them. The one place
 * `request.config` is read as settings: elsewhere it is passed on, sealed,
 * or asked which shape it was frozen in, as stored.
 */
export function frozenConfig(
	run: { readonly request: { readonly config: StoredConfigDocument } },
	catalog?: ApplicationCatalog,
): ConfigDocument | undefined {
	return currentDocument(
		run.request.config,
		catalog && {
			runtimes: catalog.layout.runtimes.map((r) => r.name),
			databases: catalog.databases.map((r) => r.name),
			webApps: catalog.webApps.map((r) => r.name),
		},
	);
}
/**
 * What a deploy's worker is given: its frozen inputs, and the target as
 * resolved when the run was requested, which the worker deploys or removes
 * exactly (checked against the records), never classifying the stage again.
 */
export function deploySnapshot(
	runId: string,
	request: DeployRequest,
): ConsoleDeploySnapshot {
	return {
		project: request.project,
		runId,
		sha: request.source.sha,
		// The worker checks the frozen document against its own revision.
		configRevision: documentRevision(request.config),
		// Recorded on the receipt, apart from the document's revision.
		settingsRevision: request.settingsRevision,
		config: request.config,
		action: request.action,
		target: request.target,
		// A preview the run creates records where it was made from.
		source: requestSource(request),
	};
}
/**
 * The command the worker runs for a request. Flags hold only names and ids
 * already checked. What the stage is (an environment, or a preview of which
 * base) is not a flag: the run's snapshot carries its target, which the
 * worker deploys or removes as given.
 */
export function commandFor(request: DeployRequest): string {
	const { target, source } = request;
	const stage = targetStage(target);
	if (request.action === "destroy") return `destroy --stage ${stage} --yes`;
	return [
		`deploy --stage ${stage}`,
		`--origin ${request.origin}`,
		...(source.number !== undefined ? [`--number ${source.number}`] : []),
		...(source.sha ? [`--sha ${source.sha}`] : []),
		...(source.branch ? [`--branch ${source.branch}`] : []),
	].join(" ");
}
/**
 * What to deploy, by origin: a pull request names its number and deploys
 * its preview; a branch deploys an environment, never a preview (no
 * preview is made for a branch); one by hand deploys any target.
 */
export type EnqueueInput = {
	readonly project: string;
	readonly action: "deploy";
	readonly repository: string;
	readonly directory?: string;
	readonly sha?: string;
	readonly branch?: string;
	readonly installationId?: number;
	/**
	 * For an automatic deploy (a pull request's preview, or an environment's
	 * branch), the parts of its delivery key its request does not hold; by
	 * hand when not given. Its trigger is made from the request.
	 */
	readonly automatic?: AutomaticKey;
} & (
	| {
			readonly origin: "pr";
			readonly target: PreviewTarget;
			readonly number: number;
	  }
	| {
			readonly origin: "branch";
			readonly target: EnvironmentTarget;
	  }
	| {
			readonly origin: "manual";
			readonly target: Target;
	  }
);
export async function enqueue(input: EnqueueInput): Promise<Run> {
	const { config } = await readDocument(input.project);
	if (!config)
		throw new Error("Configure this project in the console before deploying.");
	const problems = hostedProblems(config);
	if (problems.length) throw new Error(problems.join("\n"));
	const token = await appToken(input.installationId);
	if (!token) throw new Error("GitHub App is not installed");
	const branch =
		input.branch ??
		config.environments[targetEnvironment(input.target)]?.branch ??
		(await github.installationRepositories(token)).find((repo) =>
			sameRepository(repo.fullName, input.repository),
		)?.defaultBranch;
	if (!branch) throw new Error("Select a repository branch");
	const sha =
		input.sha ?? (await github.branchHead(token, input.repository, branch));
	const source = {
		repository: input.repository,
		directory: input.directory ?? ".",
		sha,
		branch,
		...(input.installationId ? { installationId: input.installationId } : {}),
	};
	const settings = {
		project: input.project,
		action: "deploy" as const,
		config: structuredClone(config),
		settingsRevision: deploymentSettingsRevision(config, input.target),
	};
	const { automatic } = input;
	if (input.origin === "pr") {
		const request: PullDeploy = {
			...settings,
			origin: "pr",
			target: input.target,
			source: { ...source, number: input.number },
		};
		return automatic ? submit(...pullRun(request, automatic)) : submit(request);
	}
	if (input.origin === "branch") {
		const request: BranchDeploy = {
			...settings,
			origin: "branch",
			target: input.target,
			source,
		};
		return automatic ? submit(...pushRun(request, automatic)) : submit(request);
	}
	if (automatic)
		throw new Error(
			"Only a pull request's preview or an environment's branch deploys automatically.",
		);
	return submit({
		...settings,
		origin: "manual",
		target: input.target,
		source,
	});
}
/**
 * Record a run of `request`, made for `trigger` (by hand when not given).
 * Retries reuse the frozen request, never whichever settings happen to be
 * current. A trigger that cannot be why the request is made, or whose
 * restated facts disagree with the request's, is refused
 * (`triggerProblem`). A deploy of a preview its record refuses
 * (`previewAdmissionProblem`) is refused before it is queued, as is any
 * run of a project being forgotten (`admitWork`); `start`
 * checks it again (`admissionProblem`). A trigger with a delivery key
 * the project already has a run under is that run: it is returned and
 * nothing new is queued.
 */
export async function submit(
	request: DeployRequest,
	trigger: Trigger = { kind: "manual" },
): Promise<Run> {
	const mismatch = triggerProblem(request, trigger);
	if (mismatch) throw new Error(mismatch);
	// No new work for a project being forgotten.
	await admitWork(request.project);
	// What `start` checks again before the build: refused here before it is queued.
	const problem = await previewAdmissionProblem(request);
	if (problem) throw new Error(problem);
	if (request.source.number !== undefined) {
		if (await readApproval(request.project, request.source.number)) {
			const token = await appToken(request.source.installationId);
			if (!token) throw new Error("GitHub unavailable");
			await revoke(
				request.project,
				request.source.number,
				request.source.sha,
				request.source.repository,
				token,
			);
		}
	}
	const candidate: Run = {
		id: randomBytes(16).toString("hex"),
		request,
		trigger,
		status: "queued",
		createdAt: clock.iso(),
	};
	const same = (run: Run) =>
		run.request.project === request.project && deliveredAs(run, trigger);
	const runs = await mutate((all) =>
		all.some(same) ? all : [candidate, ...all],
	);
	const saved = runs.find((run) => run.id === candidate.id || same(run));
	if (!saved) throw new Error("Run was not recorded");
	return saved;
}
/** Whether `run` was made for the delivery `trigger` keys. Triggers by hand (no key) are never one. */
export function deliveredAs(run: Run, trigger: Trigger): boolean {
	const key = deliveryKey(trigger);
	return key !== undefined && deliveryKey(run.trigger) === key;
}
/**
 * Why a deploy of a preview cannot run against the preview's record as it
 * stands now, or undefined when it can: the record names another base
 * (`previewBaseProblem`), is blocked for repair (`previewRepairProblem`),
 * or was made from another source than the request's, or from one nothing
 * says (`sourceProblem`). A preview with no record yet admits any deploy:
 * its record is written by the build, and the control plane refuses
 * another base or source there before anything is bound or built. Checked
 * when a run is submitted and again just before its build starts
 * (`start`), since a preview's record can be created, by another run,
 * between the two.
 * Removals are never refused: removing a preview is always allowed.
 */
export async function previewAdmissionProblem(
	request: DeployRequest,
): Promise<string | undefined> {
	if (request.action !== "deploy" || request.target.kind !== "preview")
		return undefined;
	const record = await hostPort.records.getPreview(
		request.project,
		request.target.name,
	);
	// Hosted: a preview is removed on its page here, never with the CLI.
	return (
		previewBaseProblem(request.target, record, "console") ??
		(record &&
			(previewRepairProblem(
				record,
				await hostPort.records.listResources(request.project),
			) ??
				sourceProblem(record, previewSource(record), requestSource(request))))
	);
}

/**
 * Why an automatic deploy (of a push or a pull request) no longer deploys
 * what its project does, or undefined when it does: it was queued from a
 * repository and directory the project has since been pointed away from
 * (or it has none now). Such a run does not start: the project's new
 * source deploys on its own (`reconcileProject`). A deploy or removal
 * asked for by hand runs the source it names (a rollback may make an
 * earlier source live again), and a removal always runs with the
 * preview's own source.
 */
export async function staleSourceProblem(
	submission: Submission,
): Promise<string | undefined> {
	const { request, trigger } = submission;
	if (trigger.kind !== "push" && trigger.kind !== "pull") return undefined;
	const found = await project(request.project);
	const current = found && projectSource(found);
	const queued = requestSource(request);
	if (current && sameSource(current, queued)) return undefined;
	return `Project ${request.project} ${current ? `now deploys ${sourceLabel(current)}` : "has no repository now"}; this ${trigger.kind === "push" ? "push" : "pull request"}'s deploy was queued from ${sourceLabel(queued)} before that changed, so it does not run.${current ? ` ${sourceLabel(current)} deploys on its own.` : ""}`;
}

/**
 * Why a run cannot start against the records as they stand now
 * (`staleSourceProblem`, `previewAdmissionProblem`); undefined when it
 * can. Asked just before the build.
 */
export async function admissionProblem(
	submission: Submission,
): Promise<string | undefined> {
	return (
		(await staleSourceProblem(submission)) ??
		(await previewAdmissionProblem(submission.request))
	);
}

/** Why a deploy from `source` cannot deploy to the preview `record`, given what is known of its source; undefined when it can. */
export function sourceProblem(
	record: PreviewRecord,
	known: PreviewSource,
	source: SourceIdentity,
): string | undefined {
	return previewSourceProblem(
		record,
		known.kind === "known" ? known.source : undefined,
		source,
		"console",
	);
}
/** Settings that cannot be read stand in as none, which deploys nothing: "Configure this environment before deploying." */
const UNREADABLE: ConfigDocument = { version: 5, environments: {} };

/** Change a running run; a run that is no longer running is left as it is. */
const whileRunning =
	(change: (run: Extract<Run, { status: "running" }>) => Run) =>
	(run: Run): Run =>
		run.status === "running" ? change(run) : run;

/**
 * Fail a running run (`startFailed`), keeping where it stopped unless
 * `phase` says otherwise. A run no longer running is left as it is.
 */
const failRun =
	(error: string, phase?: RunPhase) =>
	(run: Run): Run => {
		if (run.status !== "running") return run;
		const next = startFailed(run, error, clock.iso());
		if (next.status === "running")
			return {
				...runFields(run),
				...next,
				...(run.phase ? { phase: run.phase } : {}),
			};
		const stopped = phase ?? run.phase;
		return {
			...runFields(run),
			...next,
			...(stopped ? { phase: stopped } : {}),
		};
	};

/**
 * Start a claimed run's build, or recover one whose start is uncertain
 * (`startBuild`). Shown not to exist, a build asked for on an earlier pass
 * is asked for afresh, the run checked again first.
 */
async function start(claimed: Run): Promise<void> {
	if (claimed.status !== "running") return;
	let run: Run = claimed;
	await startBuild(claimed, {
		find: {
			job: claimed.id,
			project: claimed.request.project,
			since: claimed.startedAt,
		},
		searched: async (search) => {
			// Shown not to exist, it is no longer `preparing` either: nothing was asked for that exists.
			run = await update(
				claimed.id,
				whileRunning((current) =>
					unrecordedStart(current)
						? {
								...runFields(current),
								...searched(current, search, OPERATOR_RELEASE),
								...(current.phase && search.status !== "absent"
									? { phase: current.phase }
									: {}),
							}
						: current,
				),
			);
			return run.status === "running";
		},
		prepare: () => prepareStart(run),
		requestStart: async () =>
			unrecordedStart(
				await update(
					run.id,
					whileRunning((current) => ({
						...runFields(current),
						...requestStart(current, clock.iso()),
						phase: "preparing",
					})),
				),
			),
		failedBeforeAsking: (message) =>
			update(
				run.id,
				whileRunning((current) =>
					afterStart(current, startFailed(current, message, clock.iso())),
				),
			),
		answered: (answer) =>
			update(
				run.id,
				whileRunning((current) =>
					afterStart(current, answered(current, answer, clock.iso())),
				),
			),
	});
}

/**
 * Everything a run checks before its build is asked for: what to ask, or
 * undefined when the run failed a check (or waits on its requirements).
 */
async function prepareStart(run: Run): Promise<StartInput | undefined> {
	const token = await appToken(run.request.source.installationId);
	if (!token) throw new Error("GitHub App is not installed");
	const { request } = run;
	// A push's or pull request's run of a source the project no longer deploys does not
	// start, so it never waits on that source's requirements (its repository may be gone).
	const stale = await staleSourceProblem(run);
	if (stale) {
		await update(run.id, failRun(stale, "configuration"));
		return undefined;
	}
	if (request.action === "deploy" && !(await requirementsMet(run))) return;
	// What `submit` admitted, against the records as they stand now: a preview's record
	// may have been created since (by another run, of another base or source), and the
	// project may have been pointed at another source.
	const problem = await admissionProblem(run);
	if (problem) {
		await update(run.id, failRun(problem, "configuration"));
		return undefined;
	}
	return {
		job: run.id,
		project: request.project,
		sourceUrl: await github.archiveUrl(
			token,
			request.source.repository,
			request.source.sha,
		),
		directory: request.source.directory,
		command: commandFor(request),
		snapshot: deploySnapshot(run.id, request),
	};
}

/**
 * Whether a deploy's requirements are read and its settings meet them.
 * When not, the run is failed, or waits for its inspection to end
 * (`refreshInspections`).
 */
async function requirementsMet(run: Run): Promise<boolean> {
	const { request } = run;
	const input = {
		project: request.project,
		repository: request.source.repository,
		directory: request.source.directory,
		sha: request.source.sha,
	};
	await update(
		run.id,
		whileRunning((current) => ({ ...current, phase: "requirements" })),
	);
	const inspection = await requestInspection(input);
	if (inspection.status === "failed") {
		await update(
			run.id,
			failRun(
				`Could not read requirements: ${inspection.error || "unknown error"}`,
			),
		);
		return false;
	}
	const catalog = await inspectionCatalog(input);
	if (!catalog) {
		// Read, but what it recorded cannot be read now: waiting would wait for ever.
		if (inspection.status === "succeeded")
			await update(
				run.id,
				failRun(
					`Could not read requirements: what was read of commit ${request.source.sha} is no longer on record. Retry to read it again.`,
				),
			);
		return false;
	}
	const problems = await deploymentProblems(
		request.project,
		request.target,
		frozenConfig(run, catalog) ?? UNREADABLE,
		catalog,
	);
	if (problems.length) {
		await update(run.id, failRun(problems.join("\n"), "configuration"));
		return false;
	}
	return true;
}

/** A running run as a start leaves it (`next`): still running where it was, or failed where it stopped. */
function afterStart(
	current: Extract<Run, { status: "running" }>,
	next: ReturnType<typeof startFailed>,
): Run {
	return next.status === "running"
		? {
				...runFields(current),
				...next,
				...(current.phase ? { phase: current.phase } : {}),
			}
		: {
				...runFields(current),
				...next,
				phase: current.phase ?? "preparing",
			};
}

/**
 * An operator ends a run in flight (`endByOperator`). A cancelled run is
 * recorded failed where it stopped (its phase, else the first step its
 * action takes), so it reads as having changed nothing
 * (`failedBeforeBuild`). Undefined when neither act applies.
 */
export async function failRunByOperator(
	id: string,
	project: string,
): Promise<
	{ readonly act: "cancelled" | "forced"; readonly run: Run } | undefined
> {
	const at = clock.iso();
	let act: "cancelled" | "forced" | undefined;
	// Reset on each application: a retried compare-and-set applies `end` again.
	const end = (current: Run): Run => {
		act = undefined;
		if (current.request.project !== project) return current;
		const ended = endByOperator(current, at, "it");
		if (!ended) return current;
		act = ended.act;
		const phase =
			("phase" in current ? current.phase : undefined) ??
			(ended.act === "forced"
				? "preparing"
				: current.request.action === "deploy"
					? "requirements"
					: "configuration");
		return { ...runFields(current), ...ended.state, phase };
	};
	const run = (await listRuns()).find((other) => other.id === id);
	if (!run || end(run) === run) return undefined;
	const after = await update(id, end);
	return act && after.status === "failed" ? { act, run: after } : undefined;
}

/**
 * How a run whose build finished ends: failed with the build's `error`;
 * else succeeded, a deploy only with the receipt its build wrote.
 */
async function finish(
	run: Run,
	error: string | undefined,
): Promise<(run: Run) => Run> {
	if (error !== undefined) return failRun(error);
	const { request } = run;
	if (request.action !== "deploy")
		return (current) => ({
			...runFields(current),
			...succeeded(current, clock.iso()),
		});
	const receipt = (
		await hostPort.records.listDeploys(
			request.project,
			targetStage(request.target),
		)
	).find((receipt) => receipt.runId === run.id);
	const summary = receipt ? summarize(receipt) : undefined;
	return summary
		? (current) => ({
				...runFields(current),
				...succeeded(current, clock.iso()),
				receipt: summary,
			})
		: failRun("Build completed without a receipt for this attempt.");
}

/**
 * The scheduled worker is the only place that starts work and advances its
 * lifecycle. No queued run is claimed at or after `startBy` (a timestamp):
 * a pass claims only what it can start while it holds its lease
 * (`WORKER_PASS`).
 */
export async function refreshRuns(
	startBy = Number.POSITIVE_INFINITY,
): Promise<readonly Run[]> {
	for (const run of await listRuns()) {
		if (run.status !== "running") continue;
		if (!run.buildId) await start(run);
		else
			await trackBuild(run, {
				finished: async (build) =>
					update(
						run.id,
						await finish(
							run,
							build.status === "failed" ? build.error : undefined,
						),
					),
				save: (change) => update(run.id, change),
			});
	}
	// Serialize all infrastructure work within a project, including shared preview resources
	// and work on the project's own resources.
	const provisioning = await projectsWithActiveResourceJobs();
	const claimed: string[] = [];
	if (clock.timestamp() < startBy)
		await mutate((all) => {
			claimed.length = 0;
			const busy = new Set([
				...provisioning,
				...all
					.filter((r) => r.status === "running")
					.map((r) => r.request.project),
			]);
			for (const run of [...all].reverse())
				if (run.status === "queued" && !busy.has(run.request.project)) {
					claimed.push(run.id);
					busy.add(run.request.project);
				}
			return all.map(
				(run): Run =>
					claimed.includes(run.id)
						? { ...runFields(run), ...begin(clock.iso()) }
						: run,
			);
		});
	for (const id of claimed) {
		const run = (await listRuns()).find((r) => r.id === id);
		if (run) await start(run);
	}
	for (const run of await listRuns())
		if (
			(run.status === "succeeded" || run.status === "failed") &&
			!run.reported
		) {
			try {
				await report(run);
				await update(run.id, (current) => ({ ...current, reported: true }));
			} catch {
				/* Retry publication next tick. */
			}
		}
	return listRuns();
}
