/**
 * Where an application's code lives: a GitHub repository (`owner/name`)
 * and the directory in it that holds `telos.app.ts` (`.` for its root).
 * A project names one, and may be pointed at another; a deploy freezes the
 * one it ran, and a preview keeps the one it was made from. Two are the
 * same source only by `sameSource`: what deploys automatically, which
 * preview a pull request deploys to, and which earlier deploys a rollback
 * offers are told apart by it, so a project pointed at another repository
 * or directory is never taken for the one it pointed at before.
 */
export type SourceIdentity = {
	/** `owner/name`, as it was given. Compared without regard to case, as GitHub does. */
	readonly repository: string;
	/** A path inside the repository, normalized (`examples/shop`, or `.`). */
	readonly directory: string;
};

/** "./examples/shop/" to "examples/shop"; "", ".", "./", and "/" to ".". Never throws: what a project accepts is checked where it is saved. */
export function normalizeSourceDirectory(
	directory: string | undefined,
): string {
	const trimmed = (directory ?? "").trim();
	return trimmed.replace(/^(?:\.\/)+|\/+$/gu, "").replace(/^\.$/u, "") || ".";
}

/**
 * The source a project record or a deploy's frozen source names: its
 * repository, and its directory normalized (a missing one is the
 * repository's root). The one normalizer.
 */
export function sourceIdentity(source: {
	readonly repository: string;
	readonly directory?: string | undefined;
}): SourceIdentity {
	return {
		repository: source.repository.trim(),
		directory: normalizeSourceDirectory(source.directory),
	};
}

/** Whether two sources are the same code: the same repository (in any case) and directory. The one equality. */
export function sameSource(
	left: SourceIdentity,
	right: SourceIdentity,
): boolean {
	return sourceKey(left) === sourceKey(right);
}

/**
 * Whether two repositories (`owner/name`) are the same one: without
 * regard to case, as GitHub does. The one comparison of repositories
 * alone (a repository's root is its source at `.`), for looking one up
 * among those GitHub lists or a webhook names.
 */
export function sameRepository(left: string, right: string): boolean {
	return sameSource(
		{ repository: left, directory: "." },
		{ repository: right, directory: "." },
	);
}

/** `%` and `:` in a part of a source's key, written so the key's one `:` is always its separator. */
function keyPart(part: string): string {
	return part.replace(/%/gu, "%25").replace(/:/gu, "%3A");
}

/**
 * A source as one string, equal exactly when `sameSource` says so:
 * `<repository in lower case>:<directory>`, with exactly one `:`, between
 * the two. A `%` or `:` in either part is written `%25` or `%3A`, so two
 * sources never share a key, and the key can sit inside a delivery key. A source the console
 * accepts holds neither (a repository is `owner/name` of word characters,
 * dots and dashes; a directory a path of the same), so its key is as it
 * was before parts were escaped.
 */
export function sourceKey(source: SourceIdentity): string {
	const { repository, directory } = sourceIdentity(source);
	return `${keyPart(repository.toLowerCase())}:${keyPart(directory)}`;
}

/** A source as people read it: `acme/shop`, or `acme/shop (examples/shop)`. */
export function sourceLabel(source: SourceIdentity): string {
	const { repository, directory } = sourceIdentity(source);
	return directory === "." ? repository : `${repository} (${directory})`;
}

/** A stored source, if it is one: what a record decoded from storage keeps, and drops otherwise. */
export function readSourceIdentity(
	stored: unknown,
): SourceIdentity | undefined {
	if (!stored || typeof stored !== "object") return undefined;
	const { repository, directory } = stored as Record<string, unknown>;
	if (typeof repository !== "string" || repository.trim() === "")
		return undefined;
	if (directory !== undefined && typeof directory !== "string")
		return undefined;
	return sourceIdentity({ repository, directory });
}
