import {
	type PreviewRecord,
	type SourceIdentity,
	sameSource,
	sourceIdentity,
} from "telos/platform";
import type { DeploySource } from "./requests.ts";

/**
 * Where code comes from, as the console tells a project's sources apart: a
 * request's frozen source, a project's record, and a preview's own. Two
 * are the same only by `sameSource` (`telos/platform`).
 */

/** The repository and directory a request runs: its frozen source, normalized. */
export function requestSource(request: {
	readonly source: DeploySource;
}): SourceIdentity {
	return sourceIdentity(request.source);
}

/** The repository and directory a project's code is in now, or undefined when it has no repository. */
export function projectSource(project: {
	readonly repository?: string | undefined;
	readonly directory?: string | undefined;
}): SourceIdentity | undefined {
	return project.repository
		? sourceIdentity({
				repository: project.repository,
				directory: project.directory,
			})
		: undefined;
}

/** A preview's source as known: recorded on it, or unresolved. */
export type PreviewSource =
	| { readonly kind: "known"; readonly source: SourceIdentity }
	| { readonly kind: "unresolved" };

/**
 * The repository and directory a preview was made from, as its record
 * says. A record that does not say (one the local CLI made without a
 * repository, say) is unresolved, never guessed: such a preview is not
 * deployed to by any pull request (`previewSourceProblem`), and is removed
 * when it expires or by hand.
 */
export function previewSource(record: PreviewRecord): PreviewSource {
	return record.source
		? { kind: "known", source: record.source }
		: { kind: "unresolved" };
}

/** Whether a preview is known to be made from `source`. */
export function previewMadeFrom(
	known: PreviewSource,
	source: SourceIdentity,
): boolean {
	return known.kind === "known" && sameSource(known.source, source);
}
