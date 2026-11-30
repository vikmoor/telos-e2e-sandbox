/**
 * What a deploy or a resource instance belongs to. An environment is a
 * permanent copy of a project following one branch; a preview is a
 * temporary copy that belongs to one base environment. Both deploy as a
 * stage of their own name and both can hold resource instances, so a bare
 * name does not say which it is. Code that needs to know takes a `Target`.
 */
export type Target =
	| { readonly kind: "environment"; readonly name: string }
	| {
			readonly kind: "preview";
			readonly name: string;
			/** The base environment: whose settings, bindings, and resources it copies. */
			readonly environment: string;
	  };

export type EnvironmentTarget = Extract<
	Target,
	{ readonly kind: "environment" }
>;
export type PreviewTarget = Extract<Target, { readonly kind: "preview" }>;

/** Whether two targets are the same environment, or the same preview of the same base. */
export function sameTarget(left: Target, right: Target): boolean {
	return (
		left.kind === right.kind &&
		left.name === right.name &&
		targetEnvironment(left) === targetEnvironment(right)
	);
}

/** The previews a name is looked up among: a preview record, or anything shaped like one. */
type PreviewOfBase = { readonly name: string; readonly environment: string };

/** The environments whose previews a name can be recognized by, by the stage-name prefix each gives its previews. */
type PreviewPrefix = { readonly environment: string; readonly prefix: string };

/**
 * What a bare name refers to. This is the one place a name is classified;
 * every caller that holds a name and needs to know whether it is an
 * environment or a preview asks here, with what it knows. In order:
 *
 * 1. a name the configuration declares is that environment;
 * 2. a name the caller says is a preview of `base` is that preview;
 * 3. a name with a preview record is that preview of its base;
 * 4. a name carrying the preview prefix of exactly one environment (code-
 *    declared configuration only) is a preview of that environment; with
 *    several such environments the base must be named;
 * 5. any other name is an environment that is not configured (one that
 *    only holds resources, or only has deploys on record).
 */
export function resolveTarget(
	name: string,
	known: {
		readonly environments: Iterable<string>;
		readonly previews: readonly PreviewOfBase[];
		/** The base environment the caller names for it, as `--from` does. */
		readonly base?: string;
		readonly prefixes?: readonly PreviewPrefix[];
	},
): Target {
	for (const environment of known.environments)
		if (environment === name) return { kind: "environment", name };
	if (known.base) return { kind: "preview", name, environment: known.base };
	const preview = known.previews.find((candidate) => candidate.name === name);
	if (preview)
		return { kind: "preview", name, environment: preview.environment };
	if (isKebabCase(name)) {
		const matches = (known.prefixes ?? []).filter(
			({ prefix }) => name.startsWith(prefix) && name.length > prefix.length,
		);
		if (matches.length > 1)
			throw new Error(
				`"${name}" could be a preview of ${matches.map((match) => match.environment).join(" or ")}; say which with --from <environment>.`,
			);
		const [match] = matches;
		if (match) return { kind: "preview", name, environment: match.environment };
	}
	return { kind: "environment", name };
}

/**
 * Lowercase kebab-case: a lowercase letter, then lowercase letters, digits,
 * and hyphens. The one rule for environment, preview, app, and connection
 * names, and for a preview prefix.
 */
export const KEBAB_CASE = /^[a-z][a-z0-9-]*$/u;

/** Whether a name is lowercase kebab-case (`KEBAB_CASE`). */
export function isKebabCase(value: string): boolean {
	return KEBAB_CASE.test(value);
}

/** The name a pull request's preview deploys as. Every place that builds or parses one goes through here. */
export function pullRequestPreviewName(number: number): string {
	return `pr-${number}`;
}

/** The pull request a preview name belongs to, or undefined when it is not one `pullRequestPreviewName` builds. */
export function pullRequestNumber(name: string): number | undefined {
	const match = /^pr-([1-9][0-9]*)$/u.exec(name);
	return match?.[1] ? Number(match[1]) : undefined;
}

/** Whether a name has the pull request preview pattern, `pr-<digits>`: every such name is kept for previews. */
export function isPullRequestPreviewName(name: string): boolean {
	return /^pr-[0-9]+$/u.test(name);
}

/**
 * Why `name` cannot name something an environment owns, or undefined when
 * it can. A preview's name is its own, and every name a pull request's
 * preview would take is kept for it, so an environment (or an environment's
 * resource) of that name could later be mistaken for the preview's own. A
 * configuration validator, which reads no host, passes no previews and
 * checks the reserved pattern alone (a preview prefix it checks itself).
 */
export function environmentNameProblem(
	name: string,
	previews: readonly PreviewOfBase[] = [],
): string | undefined {
	const preview = previews.find((candidate) => candidate.name === name);
	if (preview)
		return `"${name}" is a preview of ${preview.environment}; an environment cannot take its name.`;
	if (isPullRequestPreviewName(name))
		return `"${name}": names of the form pr-<number> are reserved for pull request previews.`;
	return undefined;
}

/**
 * Why a preview cannot be created as `name`, or undefined when it can: the
 * rule of `environmentNameProblem` in the other direction. `owners` are
 * the targets the records filed under `name` belong to (its receipt, its
 * instances); one that is an environment's means the environment exists on
 * the host, declared or not, and a preview of its name would take its
 * records.
 */
export function previewNameProblem(
	name: string,
	owners: readonly Target[],
): string | undefined {
	if (
		!owners.some((owner) => owner.kind === "environment" && owner.name === name)
	)
		return undefined;
	return `"${name}" is an environment on this host (a deploy or resource of it is on record); a preview cannot take its name. Name the preview otherwise, or remove environment ${name} first.`;
}

/** The stage a target deploys as, and the name its records, receipts, and secrets are kept under. */
export function targetStage(target: Target): string {
	return target.name;
}

/** The environment whose settings a target reads: its own, or a preview's base. */
export function targetEnvironment(target: Target): string {
	return target.kind === "preview" ? target.environment : target.name;
}

/** How a target is named to a person: `production`, or `preview pr-7 of production`. */
export function targetLabel(target: Target): string {
	return target.kind === "preview"
		? `preview ${target.name} of ${target.environment}`
		: target.name;
}

/** Whether a stored value is a well-formed `Target`, as a reader of stored records checks one before trusting it. */
export function isTarget(value: unknown): value is Target {
	if (!value || typeof value !== "object") return false;
	const target = value as Partial<Record<string, unknown>>;
	if (typeof target.name !== "string") return false;
	return (
		target.kind === "environment" ||
		(target.kind === "preview" && typeof target.environment === "string")
	);
}

/**
 * A stored target read as a `Target`, also accepting a preview's base
 * under `from`, as the console's workspace migration reads old deploy runs.
 * A preview with no base reads as an environment of its own name.
 */
export function upgradeTarget(stored: {
	readonly kind: "environment" | "preview";
	readonly name: string;
	readonly environment?: string;
	readonly from?: string;
}): Target {
	const base = stored.environment ?? stored.from;
	return stored.kind === "preview" && base
		? { kind: "preview", name: stored.name, environment: base }
		: { kind: "environment", name: stored.name };
}
