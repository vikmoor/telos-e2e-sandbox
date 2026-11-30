/**
 * Which Neon objects one database instance is, as its record's details
 * hold them. Neon reads its own details only through `readNeonIdentity`.
 *
 * - `project`: the Neon project holding it. Stored under the instance's
 *   project key (`project`, or `project.<group>` for an instance realized
 *   on its own), as it always has been.
 * - `branch`: the branch holding its databases: a fresh instance's
 *   project default branch, a fork's own branch. Absent only on a fresh
 *   instance recorded before Telos kept it, whose databases are on its
 *   project's default branch by construction.
 * - `parentBranch`: for a fork, the branch it was created from, exactly as
 *   it was passed when the branch was created. Absent on a fresh instance,
 *   and on a fork created before Telos passed a parent, which Neon made
 *   from its project's default branch.
 *
 * Keys may carry the provider's prefix (`neon.project`), as details a
 * stage recorded beside another provider's did.
 */
export type NeonIdentity = {
	readonly project: string;
	readonly branch?: string;
	readonly parentBranch?: string;
};

/** Neon's ids: letters, digits, `-` and `_`, such as `br-cool-darkness-123456`. */
const NEON_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;

/** The key a branch detail is stored under. */
export const BRANCH_DETAIL = "branch";
/** The key a fork's parent branch is stored under. */
export const PARENT_BRANCH_DETAIL = "parentBranch";

export type NeonIdentityResult =
	| { readonly ok: true; readonly identity: NeonIdentity }
	| { readonly ok: false; readonly problem: string };

/**
 * The identity a record's details state, checked: a project, and any
 * branch or parent branch present must be a Neon id. `projectKey` is the
 * instance's own project key.
 */
export function readNeonIdentity(
	details: Readonly<Record<string, string>>,
	projectKey: string,
): NeonIdentityResult {
	const read = (key: string): string | undefined =>
		details[key] ?? details[`neon.${key}`];
	const project = read(projectKey);
	if (project === undefined)
		return { ok: false, problem: "names no Neon project" };
	const fields = {
		project,
		branch: read(BRANCH_DETAIL),
		parentBranch: read(PARENT_BRANCH_DETAIL),
	};
	for (const [field, value] of Object.entries(fields))
		if (value !== undefined && !NEON_ID.test(value))
			return {
				ok: false,
				problem: `records a Neon ${field === "parentBranch" ? "parent branch" : field} that is not a Neon id (${JSON.stringify(value)})`,
			};
	return {
		ok: true,
		identity: {
			project,
			...(fields.branch !== undefined ? { branch: fields.branch } : {}),
			...(fields.parentBranch !== undefined
				? { parentBranch: fields.parentBranch }
				: {}),
		},
	};
}
