import type { Part } from "./graph.ts";
import { settingChanges } from "./pending.ts";

type Target = NonNullable<Part["target"]>;

/**
 * What a service runs on, as its settings are written: its own provider,
 * connection, and region, or the environment's (`inherit`), and a runtime's
 * size on AWS. Null sizing is the default, written as no setting at all.
 */
export type RunsOnValues = {
	readonly provider: "inherit" | "aws" | "neon";
	readonly connection: string;
	readonly region: string;
	readonly memoryMb: number | null;
	readonly timeoutSeconds: number | null;
};

/** What a service's target says, as the values that would write it again. */
export function valuesOf(target: Target): RunsOnValues {
	return {
		provider:
			target.source === "environment"
				? "inherit"
				: (target.provider as "aws" | "neon"),
		connection: target.connection,
		region: target.region,
		memoryMb: target.memoryMb ?? null,
		timeoutSeconds: target.timeoutSeconds ?? null,
	};
}

/** Whether two sets of values write the same thing. */
export const sameRunsOn = (a: RunsOnValues, b: RunsOnValues) =>
	a.provider === b.provider &&
	a.connection === b.connection &&
	a.region === b.region &&
	(a.memoryMb ?? null) === (b.memoryMb ?? null) &&
	(a.timeoutSeconds ?? null) === (b.timeoutSeconds ?? null);

/**
 * The request that writes `values` for `part`. Sizing is sent for a
 * runtime that will run on AWS, as null when it is the default: left out,
 * the server keeps whatever is set now, so putting a default back would
 * change nothing.
 */
export function runsOnRequest(part: Part, values: RunsOnValues) {
	const aws =
		part.kind === "runtime" &&
		(values.provider === "inherit"
			? part.inherited.provider === "aws"
			: values.provider === "aws");
	return {
		kind: part.kind === "webApp" ? ("webApps" as const) : ("runtimes" as const),
		name: part.name,
		provider: values.provider,
		connection: values.connection,
		region: values.region,
		...(aws
			? {
					memoryMb: values.memoryMb ?? null,
					timeoutSeconds: values.timeoutSeconds ?? null,
				}
			: {}),
	};
}

/** "memory 512 → 2048 MB", or what was chosen in general words. */
export function sayRunsOn(
	part: Part,
	from: RunsOnValues,
	to: RunsOnValues,
): string {
	const said = runsOnChanges(part, from, to);
	return said.length ? said.join(", ") : "what it runs on";
}

/**
 * What a step leaves, said by its result alone so it cannot be read
 * backwards: "memory back to 1024 MB" after an undo, "memory to 2048 MB
 * again" after a redo.
 */
export function sayResult(
	part: Part,
	from: RunsOnValues,
	to: RunsOnValues,
	how: "back" | "again",
): string {
	const said = runsOnChanges(part, from, to).map((change) => {
		const [, setting, now] = /^(\w+) .+? → (.+)$/u.exec(change) ?? [];
		if (setting === undefined || now === undefined) return change;
		return how === "back"
			? `${setting} back to ${now}`
			: `${setting} to ${now} again`;
	});
	return said.length
		? said.join(", ")
		: how === "back"
			? "what it runs on put back"
			: "what it runs on changed again";
}

function runsOnChanges(
	part: Part,
	from: RunsOnValues,
	to: RunsOnValues,
): string[] {
	const target = (values: RunsOnValues): Target => ({
		...(part.target ?? part.inherited),
		...(values.provider === "inherit"
			? { ...part.inherited, source: "environment" as const }
			: {
					provider: values.provider,
					connection: values.connection,
					region: values.region,
					source: "own" as const,
				}),
		memoryMb: values.memoryMb,
		timeoutSeconds: values.timeoutSeconds,
		customCredentials: false,
	});
	return settingChanges(part.kind, target(to), target(from));
}
