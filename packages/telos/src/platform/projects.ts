import { CONSOLE_RECORDS_PROJECT, CONSOLE_STORES } from "./console.ts";
import type { Host } from "./host.ts";

/**
 * Where a project's index entry stands. Forgetting marks the entry
 * `forgetting`, which keeps the name reserved and admits no new work; what
 * the console kept is removed; only then is the entry removed, freeing the
 * name. A stored entry with no lifecycle is active.
 */
export type ProjectLifecycle =
	| { readonly state: "active" }
	| { readonly state: "forgetting"; readonly since: string };

/** The lifecycle of an entry stored without one, or created now. */
export const ACTIVE_PROJECT: ProjectLifecycle = { state: "active" };

/** A project's name (its application's), creation time, and for one with code, its repository and directory. */
export type ProjectDetails =
	| {
			readonly name: string;
			readonly repository: string;
			/** The application's directory in the repository; the root when absent. */
			readonly directory?: string;
			readonly createdAt: string;
	  }
	| {
			readonly name: string;
			readonly repository?: never;
			readonly directory?: never;
			readonly createdAt: string;
	  };

/** A project in the workspace's index, with its lifecycle. */
export type ProjectRecord = ProjectDetails & {
	readonly lifecycle: ProjectLifecycle;
};

/** A project record as stored: flat fields, and a lifecycle only while it is not active. */
type StoredProjectRecord = {
	readonly name: string;
	readonly repository?: string;
	readonly directory?: string;
	readonly createdAt: string;
	readonly lifecycle?: { readonly state?: string; readonly since?: string };
};

/** A stored project record, read: a directory is kept only with the repository it is in, and no lifecycle is `active`. The stored JSON is not changed. */
export function upgradeProjectRecord(
	stored: StoredProjectRecord,
): ProjectRecord {
	const { repository, directory, lifecycle: stage, ...rest } = stored;
	const lifecycle: ProjectLifecycle =
		stage?.state === "forgetting"
			? { state: "forgetting", since: stage.since ?? stored.createdAt }
			: ACTIVE_PROJECT;
	return repository
		? {
				...rest,
				repository,
				...(directory ? { directory } : {}),
				lifecycle,
			}
		: { ...rest, lifecycle };
}

/** A record as it is stored: an active one with no lifecycle. */
function storedProjectRecord(record: ProjectRecord): StoredProjectRecord {
	const { lifecycle, ...details } = record;
	return lifecycle.state === "active" ? details : { ...details, lifecycle };
}

/** Whether a project's entry is being forgotten: its name is reserved, and it admits no new work. */
export function isForgetting(record: ProjectRecord | undefined): boolean {
	return record?.lifecycle.state === "forgetting";
}

/** Why no new work is admitted for a project being forgotten (`ProjectLifecycle`). */
export function forgettingProblem(name: string): string {
	return `${name} is being removed; nothing new can be started for it. Removing it again finishes the removal, after which the name can be used again.`;
}

/** Where the workspace keeps project records: one sealed index under the console's own project. */
export const PROJECTS = {
	project: CONSOLE_RECORDS_PROJECT,
	...CONSOLE_STORES.projects,
} as const;

function parseProjects(raw: string | undefined): readonly ProjectRecord[] {
	return raw
		? (JSON.parse(raw) as StoredProjectRecord[]).map(upgradeProjectRecord)
		: [];
}

export async function readProjects(
	host: Pick<Host, "secrets">,
): Promise<readonly ProjectRecord[]> {
	return parseProjects(
		await host.secrets.get(PROJECTS.project, PROJECTS.stage, PROJECTS.name),
	);
}

/** What one change to the project index decides from the index it read: the records to write (none: leave it), and what to answer. */
export type ProjectsChange<T> = {
	readonly records?: readonly ProjectRecord[];
	readonly result: T;
};

/**
 * Change the project index by compare-and-set, working `change` out again
 * whenever the index changed in between. Every write to the index goes
 * through here.
 */
export async function changeProjects<T>(
	host: Host,
	change: (
		records: readonly ProjectRecord[],
	) => ProjectsChange<T> | Promise<ProjectsChange<T>>,
): Promise<T> {
	const store = host.secrets;
	for (let attempt = 0; attempt < 12; attempt++) {
		const raw = await store.get(
			PROJECTS.project,
			PROJECTS.stage,
			PROJECTS.name,
		);
		const { records, result } = await change(parseProjects(raw));
		if (!records) return result;
		const value = JSON.stringify(
			[...records]
				.sort((a, b) => a.name.localeCompare(b.name))
				.map(storedProjectRecord),
		);
		if (
			await store.compareAndSet(
				PROJECTS.project,
				PROJECTS.stage,
				PROJECTS.name,
				raw,
				value,
			)
		)
			return result;
	}
	throw new Error("Projects are busy; try again");
}

/** Record a new, active project unless one of its name is already recorded. Returns the record on file and whether this call created it. */
export function insertProject(
	host: Host,
	details: ProjectDetails,
): Promise<{ readonly created: boolean; readonly record: ProjectRecord }> {
	return changeProjects<{
		readonly created: boolean;
		readonly record: ProjectRecord;
	}>(host, (records) => {
		const existing = records.find((other) => other.name === details.name);
		if (existing) return { result: { created: false, record: existing } };
		const record: ProjectRecord = { ...details, lifecycle: ACTIVE_PROJECT };
		return { records: [...records, record], result: { created: true, record } };
	});
}

/** Replace a project's details with what `update` makes of the record on file. Refused for a project being forgotten. */
export function updateProject(
	host: Host,
	name: string,
	update: (existing: ProjectRecord | undefined) => ProjectDetails,
): Promise<ProjectRecord> {
	return changeProjects(host, (records) => {
		const existing = records.find((other) => other.name === name);
		if (isForgetting(existing)) throw new Error(forgettingProblem(name));
		const record: ProjectRecord = {
			...update(existing),
			lifecycle: ACTIVE_PROJECT,
		};
		return {
			records: [...records.filter((other) => other.name !== name), record],
			result: record,
		};
	});
}

/** Remove a project's record. Returns the record removed, if there was one. */
export function removeProject(
	host: Host,
	name: string,
): Promise<ProjectRecord | undefined> {
	return changeProjects(host, (records) => {
		const record = records.find((other) => other.name === name);
		return record
			? {
					records: records.filter((other) => other.name !== name),
					result: record,
				}
			: { result: undefined };
	});
}
