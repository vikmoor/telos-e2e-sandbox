import type { StoryboardReport, StoryboardStep } from "@telos/compiler";

export type ConsoleStoryboardStep = {
	readonly id: number;
	readonly parentId: number | null;
	readonly depth: number;
	readonly kind:
		| "command"
		| "query"
		| "job"
		| "transaction"
		| "enqueue"
		| "port"
		| "repository"
		| "clock";
	readonly target: string;
	readonly method?: string;
	readonly status: "ok" | "rejected" | "failed" | "committed" | "rolled_back";
	readonly durationMs: number;
	readonly input?: unknown;
	readonly output?: unknown;
	readonly error?: { readonly code: string; readonly message?: string };
	readonly meta?: Readonly<Record<string, unknown>>;
};

export type ConsoleStoryboardScenario = {
	readonly file: string;
	readonly name: string;
	readonly status: "passed" | "failed" | "unknown";
	readonly durationMs: number;
	readonly steps: readonly ConsoleStoryboardStep[];
};

export type ConsoleStoryboardReport = {
	readonly version: 1;
	readonly application?: string;
	readonly generatedAt: string;
	readonly scenarios: readonly ConsoleStoryboardScenario[];
};

function flattenSteps(
	steps: readonly StoryboardStep[],
	parentId: number | null,
	depth: number,
	out: ConsoleStoryboardStep[],
): void {
	for (const step of steps) {
		out.push({
			id: step.id,
			parentId,
			depth,
			kind: step.kind,
			target: step.target,
			...(step.method !== undefined ? { method: step.method } : {}),
			status: step.status,
			durationMs: step.durationMs,
			...(step.input !== undefined ? { input: step.input } : {}),
			...(step.output !== undefined ? { output: step.output } : {}),
			...(step.error !== undefined ? { error: step.error } : {}),
			...(step.meta !== undefined ? { meta: step.meta } : {}),
		});
		if (step.children.length > 0) {
			flattenSteps(step.children, step.id, depth + 1, out);
		}
	}
}

/** Convert a nested `StoryboardReport` to an acyclic wire representation preserving exact parent/child nesting. */
export function flattenStoryboardReport(
	report: StoryboardReport,
): ConsoleStoryboardReport {
	return {
		version: report.version,
		...(report.application !== undefined
			? { application: report.application }
			: {}),
		generatedAt: report.generatedAt,
		scenarios: report.scenarios.map((scenario) => {
			const flat: ConsoleStoryboardStep[] = [];
			flattenSteps(scenario.steps, null, 0, flat);
			return {
				file: scenario.file,
				name: scenario.name,
				status: scenario.status,
				durationMs: scenario.durationMs,
				steps: flat,
			};
		}),
	};
}
