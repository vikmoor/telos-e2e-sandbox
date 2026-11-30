import { clock } from "telos/clock";
import {
	ACTIVE_PROJECT,
	changeProjects,
	insertProject,
	isForgetting,
	normalizeSourceDirectory,
	PROJECTS,
	type ProjectLifecycle,
	type ProjectRecord,
	readProjects,
	type SourceIdentity,
	sameRepository,
	sameSource,
	targetStage,
	updateProject,
} from "telos/platform";
import { isActive } from "~registry/domain/execution.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import { forgetHistory } from "../deploys/history.ts";
import { projectSource } from "../deploys/sources.ts";
import { forgetProjectRuns, listRuns } from "../deploys/store.ts";
import { listResourceJobs } from "../resources/jobs.ts";
import { admitWork } from "./admission.ts";
import {
	ownsAnything,
	projectInventory,
	projectRemovalProblems,
} from "./ownership.ts";

/** Whether an application of a project is deployed in any environment or preview now. Says nothing about whether it can be removed. */
type Deployed = { readonly deployed: boolean };

/**
 * A project with a record in the index: when it was created, where its code
 * lives, and where its lifecycle stands (`ProjectLifecycle`): one being
 * forgotten is listed as being removed, and admits no new work.
 */
export type RecordedProject = ProjectRecord &
	Deployed & { readonly recovered: false };

/**
 * A project whose record was lost but that still owns something: known by
 * its name only, with no creation time or repository on file.
 */
export type RecoveredProject = {
	readonly name: string;
	readonly recovered: true;
	readonly repository?: undefined;
	readonly directory?: undefined;
} & Deployed;

/** A project as the console shows it: recorded, or recovered from what it owns. */
export type Project = RecordedProject | RecoveredProject;

/**
 * A project record as the API sends it. The wire has no type for "no
 * repository, so no directory" (a field that is never present), so both are
 * sent optional; the console's `ProjectRecord` keeps the union.
 */
export type ProjectRecordView = {
	readonly name: string;
	readonly createdAt: string;
	readonly repository?: string;
	readonly directory?: string;
	/** `active`, or `forgetting` since `since`: being removed, admitting no new work. */
	readonly lifecycle: {
		readonly state: ProjectLifecycle["state"];
		readonly since?: string;
	};
};

/** A project as the API sends it: recorded (see `ProjectRecordView`) or recovered. */
export type ProjectView =
	| (ProjectRecordView & Deployed & { readonly recovered: false })
	| RecoveredProject;

export function viewProjectRecord(record: ProjectRecord): ProjectRecordView {
	return record;
}

export function viewProject(project: Project): ProjectView {
	return project;
}

async function present(record: ProjectRecord): Promise<RecordedProject> {
	return {
		...record,
		recovered: false,
		deployed: (await hostPort.records.listReceipts(record.name)).length > 0,
	};
}

/** A project with no record that still owns something. A name with a record (active, or being forgotten) is never one. */
async function recovered(name: string): Promise<RecoveredProject | undefined> {
	const inventory = await projectInventory(name, { work: true });
	if (!ownsAnything(inventory)) return undefined;
	return { name, recovered: true, deployed: inventory.receipts.length > 0 };
}

/**
 * Every project: those with records, and those whose record was lost but
 * that still own something (`ownsAnything`), found from what the host
 * holds records for and from the work queues, so a project removed from
 * the index while it still owned something reappears rather than leaving
 * its infrastructure unlisted. A project being forgotten keeps its record,
 * so it is listed as being removed, never as one recovered.
 */
export async function listProjects(): Promise<readonly Project[]> {
	const [records, held, jobs, runs] = await Promise.all([
		readProjects(hostPort),
		hostPort.records.listProjects(),
		listResourceJobs(),
		listRuns(),
	]);
	const indexed = new Set(records.map((record) => record.name));
	const candidates = new Set(
		[
			...held,
			...jobs.filter(isActive).map((job) => job.project),
			...runs.filter(isActive).map((run) => run.request.project),
		].filter((name) => !indexed.has(name) && name !== PROJECTS.project),
	);
	const found: Project[] = [
		...(await Promise.all(records.map(present))),
		...(
			await Promise.all([...candidates].map((name) => recovered(name)))
		).filter((project): project is RecoveredProject => project !== undefined),
	];
	return found.sort((left, right) => left.name.localeCompare(right.name));
}

/** One project by name: its record, or, without one, what it still owns (as `listProjects` finds it). */
export async function project(name: string): Promise<Project | undefined> {
	const record = (await readProjects(hostPort)).find(
		(candidate) => candidate.name === name,
	);
	if (record) return present(record);
	return name === PROJECTS.project ? undefined : recovered(name);
}

/**
 * Projects whose code lives in a repository: a monorepo may hold several.
 * Only a record names a repository. A project being forgotten is none of
 * them: its pushes and pull requests reach nothing.
 */
export async function projectsOn(
	repository: string,
): Promise<readonly Project[]> {
	return Promise.all(
		(await readProjects(hostPort))
			.filter(
				(candidate) =>
					!isForgetting(candidate) &&
					candidate.repository !== undefined &&
					sameRepository(candidate.repository, repository),
			)
			.map(present),
	);
}

type ProjectInput = {
	readonly name: string;
	readonly repository?: string;
	readonly directory?: string;
};

function projectRecord(input: ProjectInput, createdAt: string) {
	return {
		name: input.name,
		createdAt,
		...(input.repository ? { repository: input.repository } : {}),
		...(input.repository && input.directory
			? { directory: input.directory }
			: {}),
	};
}

/**
 * Record a new project. Undefined when a record of its name exists (active,
 * or being forgotten): of two creations of one name, one wins. What an
 * earlier project of the name left behind is forgotten first, through the
 * same reserved transition (`forgetProject`), so the new project inherits
 * none of it.
 */
export async function createProjectRecord(
	input: ProjectInput,
): Promise<ProjectRecord | undefined> {
	if (!(await project(input.name))) {
		const problems = await forgetProject(input.name);
		if (problems.length > 0) return undefined;
	}
	const { created, record } = await insertProject(
		hostPort,
		projectRecord(input, clock.iso()),
	);
	return created ? record : undefined;
}

/** Set where a project's code lives, keeping its creation time; records a recovered project anew. */
export async function saveProject(input: ProjectInput): Promise<ProjectRecord> {
	return (await setProjectSource(input)).record;
}

/**
 * A project pointed at another repository or directory than it was: a
 * transition, not an edit of a name. What was made from the source before
 * keeps it: its deploys' frozen requests, and each preview's record. So
 * from the next pass every environment that deploys on push deploys the
 * new source as a new request, even at the same commit and settings
 * (`automaticTrigger`); a pull request deploys only to a preview made from
 * the new source, and a preview made from the old one is no longer its
 * pull request's (`previewSourceProblem`), and is removed when it expires,
 * when its own pull request closes, or by hand, with its own source.
 * Rollback offers the old source's deploys as other choices (`same`).
 */
export type SourceChange = {
	readonly from: SourceIdentity;
	readonly to: SourceIdentity;
};

/** The change from `before` to `after`, or undefined when the source is the same (or there was none before). */
export function sourceChange(
	before: ProjectRecord | undefined,
	after: ProjectRecord,
): SourceChange | undefined {
	const from = before && projectSource(before);
	const to = projectSource(after);
	return from && to && !sameSource(from, to) ? { from, to } : undefined;
}

/** Set where a project's code lives (see `saveProject`), saying whether that changed its source (`SourceChange`). */
export async function setProjectSource(input: ProjectInput): Promise<{
	readonly record: ProjectRecord;
	readonly change: SourceChange | undefined;
}> {
	// A project being forgotten is not pointed anywhere (`updateProject` refuses it too, atomically).
	await admitWork(input.name);
	let before: ProjectRecord | undefined;
	const record = await updateProject(hostPort, input.name, (existing) => {
		// Read again on each attempt of the compare-and-set: the change is from what it replaced.
		before = existing;
		return projectRecord(input, existing?.createdAt ?? clock.iso());
	});
	return { record, change: sourceChange(before, record) };
}

/** What a project still owns (`projectRemovalProblems`), work in flight included: why it cannot be forgotten now. */
async function removalProblems(name: string): Promise<readonly string[]> {
	return projectRemovalProblems(await projectInventory(name, { work: true }));
}

/**
 * What a project owns other than its stored footprints: what a forget
 * being resumed checks first. The clean-up (`forgetIncarnation`) deletes
 * the footprint records last, so a forget cut short can leave some behind
 * as its own leftover. The check before the name is released counts
 * footprints too.
 */
async function ownedBeyondFootprints(name: string): Promise<readonly string[]> {
	const inventory = await projectInventory(name, { work: true });
	return projectRemovalProblems({ ...inventory, footprints: [] });
}

/** Put a project being forgotten back as active: it owns something after all. Returns the problems. */
async function reactivate(
	name: string,
	problems: readonly string[],
): Promise<readonly string[]> {
	await changeProjects(hostPort, (records) => {
		const record = records.find((candidate) => candidate.name === name);
		if (!record || !isForgetting(record)) return { result: undefined };
		return {
			records: records.map((candidate) =>
				candidate === record
					? { ...record, lifecycle: ACTIVE_PROJECT }
					: candidate,
			),
			result: undefined,
		};
	});
	return problems;
}

/**
 * Forget a project that owns nothing (`projectRemovalProblems`), as a
 * lifecycle transition on its index entry (`ProjectLifecycle`):
 *
 * 1. Unless its entry is already `forgetting`, what it owns is checked,
 *    and only if it owns nothing is the entry changed to `forgetting`
 *    (one compare-and-set on the index; a name with no entry gets one, so
 *    a name holding only what an earlier project left is reserved too).
 *    From then on the name is reserved: creating a project of it is
 *    refused, and no new work is admitted for it (`admitWork`).
 * 2. What it owns is checked again: work admitted between the first check
 *    and the transition, by something that read the entry as active, puts
 *    the entry back as active, and the problems are returned. A forget
 *    being resumed checks what it owns apart from stored footprints
 *    (`ownedBeyondFootprints`) in the same way.
 * 3. What the console kept of the project is removed (`forgetIncarnation`),
 *    each step repeatable.
 * 4. The entry is removed, which frees the name, by a compare-and-set that
 *    checks once more that it owns nothing; if it does, the entry is put
 *    back as active instead, and the problems are returned.
 *
 * Cut short anywhere after step 1, the entry stays `forgetting`: forgetting
 * it again resumes from step 2, and so does the worker on its next pass
 * (`resumeForgetting`), so the name is released only once every step has
 * run. Work admitted by something that read the entry as active before
 * step 1 and wrote after step 4 is not refused; it leaves evidence
 * `listProjects` finds, so the project reappears rather than its
 * infrastructure going unlisted. Returns what it still owns; empty once
 * it is forgotten.
 */
export async function forgetProject(name: string): Promise<readonly string[]> {
	if (name === PROJECTS.project) return [`${name} is the console's own.`];
	const since = clock.iso();
	const transition = await changeProjects<
		{ readonly problems: readonly string[] } | { readonly began: boolean }
	>(hostPort, async (records) => {
		const record = records.find((candidate) => candidate.name === name);
		if (isForgetting(record)) return { result: { began: false } };
		const before = await removalProblems(name);
		if (before.length > 0) return { result: { problems: before } };
		const forgetting: ProjectRecord = {
			...(record ?? { name, createdAt: since }),
			lifecycle: { state: "forgetting", since },
		};
		return {
			records: [
				...records.filter((candidate) => candidate.name !== name),
				forgetting,
			],
			result: { began: true },
		};
	});
	if ("problems" in transition) return transition.problems;
	// Something arrived while it was being marked: the project stays, active.
	const after = transition.began
		? await removalProblems(name)
		: await ownedBeyondFootprints(name);
	if (after.length > 0) return reactivate(name, after);
	await forgetIncarnation(name);
	return changeProjects<readonly string[]>(hostPort, async (records) => {
		const record = records.find((candidate) => candidate.name === name);
		// Released by another forget of it that finished first (or made again since): done.
		if (!isForgetting(record)) return { result: [] };
		const left = await removalProblems(name);
		if (left.length > 0)
			return {
				records: records.map((candidate) =>
					candidate === record
						? { ...candidate, lifecycle: ACTIVE_PROJECT }
						: candidate,
				),
				result: left,
			};
		return {
			records: records.filter((candidate) => candidate.name !== name),
			result: [],
		};
	});
}

/**
 * Finish every forget that was cut short: each project whose entry is
 * still `forgetting` is forgotten again (`forgetProject`), which either
 * releases its name or, where it owns something after all, puts it back
 * as active. The worker runs this each pass, so an interrupted forget
 * finishes without anyone asking. Returns what each that could not be
 * forgotten still owns, and why each that failed did.
 */
export async function resumeForgetting(): Promise<readonly string[]> {
	const problems: string[] = [];
	for (const record of await readProjects(hostPort)) {
		if (!isForgetting(record)) continue;
		try {
			for (const problem of await forgetProject(record.name))
				problems.push(
					`${record.name}: kept, as it owns something again: ${problem}`,
				);
		} catch (error) {
			problems.push(
				`${record.name}: still being removed: ${(error as Error).message}`,
			);
		}
	}
	return problems;
}

/**
 * Remove what the console keeps of a forgotten project under its name,
 * which belongs to that incarnation, so a project made again under the
 * name inherits none of it: footprints of attempts that did not
 * complete, deliveries already queued, live deploys to roll back to or
 * retry, approvals of its pull requests. Called only while the name's
 * entry is `forgetting` and it owned nothing when that began
 * (`forgetProject`). Each step removes only what is left, so a forget cut
 * short is finished by running it again. Approvals and rollback records,
 * which name runs, go before the runs; the runs before archived history,
 * since compacting the run queue moves finished runs into history.
 *
 * What is kept: its settings document and its secrets, which are what
 * someone configured rather than evidence of what ran, and are what a
 * project made again under the name is set up with.
 */
async function forgetIncarnation(name: string): Promise<void> {
	// Each imports this module, directly or through the settings: read here to keep the cycle out of module loading.
	const [{ forgetRollbacks }, { forgetApprovals }, { forgetInspections }] =
		await Promise.all([
			import("../deploys/rollback.ts"),
			import("../pulls/reviews.ts"),
			import("../resources/requirements.ts"),
		]);
	await forgetApprovals(name);
	await forgetRollbacks(name);
	await forgetInspections(name);
	await forgetProjectRuns(name);
	await forgetHistory(name);
	for (const footprint of await hostPort.records.listFootprints(name))
		await hostPort.records.deleteFootprint(
			name,
			targetStage(footprint.target),
			footprint.attempt,
		);
}

/**
 * A directory a project may be saved with, normalized as every source is
 * (`normalizeSourceDirectory`: "./examples/shop/" to "examples/shop"; "",
 * "." and "/" to "."); refused when it is not a path inside the repository.
 */
export function normalizeDirectory(directory: string): string {
	const normalized = normalizeSourceDirectory(directory);
	if (
		normalized.startsWith("/") ||
		normalized.split("/").includes("..") ||
		!/^[\w./-]+$/u.test(normalized)
	)
		throw new Error("Directory must be a path inside the repository.");
	return normalized;
}

export const REPOSITORY = /^[\w.-]+\/[\w.-]+$/u;
