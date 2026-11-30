import type { EnvironmentSpec } from "telos/platform";
import type { PullRequest } from "~registry/ports/github/github.port.ts";

/** Exact matching only: one configured environment owns each protected branch. */
export function previewBase(
	environments: Readonly<Record<string, EnvironmentSpec>>,
	pull: PullRequest,
): string | undefined {
	if (pull.fork || pull.draft || pull.state !== "open") return undefined;
	return Object.keys(environments).find(
		(name) =>
			environments[name]?.branch === pull.base &&
			environments[name]?.previews !== undefined,
	);
}
