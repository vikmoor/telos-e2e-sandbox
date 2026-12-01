import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BusinessError } from "../../api/error.ts";
import { ApiError } from "../../api/index.ts";
import { runtimeSpan } from "../../trace/index.ts";

export type StoryboardStepKind =
	| "command"
	| "query"
	| "job"
	| "transaction"
	| "enqueue"
	| "port"
	| "repository"
	| "clock";

export type StoryboardStatus =
	| "ok"
	| "rejected"
	| "failed"
	| "committed"
	| "rolled_back";

export type StoryboardStepError = {
	readonly code: string;
	readonly message?: string;
};

export type StoryboardStep = {
	readonly id: number;
	readonly kind: StoryboardStepKind;
	readonly target: string;
	readonly method?: string;
	status: StoryboardStatus;
	durationMs: number;
	readonly input?: unknown;
	output?: unknown;
	error?: StoryboardStepError;
	readonly meta?: Readonly<Record<string, unknown>>;
	readonly children: StoryboardStep[];
};

export type StoryboardScenario = {
	readonly file: string;
	readonly name: string;
	readonly status: "passed" | "failed" | "unknown";
	readonly durationMs: number;
	readonly steps: readonly StoryboardStep[];
};

export type StoryboardWorkerSnapshot = {
	readonly scenarios: readonly StoryboardScenario[];
};

type ActiveScenario = {
	readonly file: string;
	readonly name: string;
	readonly startedAt: number;
	readonly steps: StoryboardStep[];
};

const MAX_DEPTH = 5;
const MAX_ARRAY_ITEMS = 20;
const MAX_STRING_CHARS = 400;

let memoryMode = false;
let stepSeq = 0;
let activeScenario: ActiveScenario | undefined;
const completedScenarios: StoryboardScenario[] = [];
const spanStorage = new AsyncLocalStorage<StoryboardStep>();

function storyboardDir(): string | undefined {
	return process.env.TELOS_STORYBOARD_DIR;
}

export function isStoryboardActive(): boolean {
	return memoryMode || storyboardDir() !== undefined;
}

/** Enable in-memory storyboard recording (useful in unit tests without env vars). */
export function enableStoryboardInMemory(enabled: boolean): void {
	memoryMode = enabled;
	if (!enabled) {
		activeScenario = undefined;
	}
}

export function resetStoryboardBuffer(): void {
	activeScenario = undefined;
	completedScenarios.length = 0;
	stepSeq = 0;
}

export function storyboardSnapshot(): StoryboardWorkerSnapshot {
	return { scenarios: [...completedScenarios] };
}

function sanitizeValue(
	value: unknown,
	depth = 0,
	seen = new WeakSet<object>(),
): unknown {
	if (value === null || value === undefined) return value;
	if (typeof value === "boolean" || typeof value === "number") return value;
	if (typeof value === "bigint") return value.toString();
	if (typeof value === "string") {
		return value.length > MAX_STRING_CHARS
			? `${value.slice(0, MAX_STRING_CHARS)}…`
			: value;
	}
	if (typeof value === "function") return "[Function]";
	if (typeof value === "symbol") return value.toString();
	if (value instanceof Date) return value.toISOString();
	if (value instanceof Error) {
		return { name: value.name, message: value.message };
	}
	if (typeof value !== "object") return String(value);
	if (seen.has(value)) return "[Circular]";
	if (depth >= MAX_DEPTH) return Array.isArray(value) ? "[Array]" : "[Object]";
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			const sliced = value
				.slice(0, MAX_ARRAY_ITEMS)
				.map((item) => sanitizeValue(item, depth + 1, seen));
			if (value.length > MAX_ARRAY_ITEMS) {
				sliced.push(`… (+${value.length - MAX_ARRAY_ITEMS} more)`);
			}
			return sliced;
		}
		const entries = Object.entries(value as Record<string, unknown>);
		const out: Record<string, unknown> = {};
		for (const [key, entry] of entries.slice(0, 30)) {
			if (entry === undefined) continue;
			out[key] = sanitizeValue(entry, depth + 1, seen);
		}
		if (entries.length > 30) {
			out["…"] = `+${entries.length - 30} keys`;
		}
		return out;
	} finally {
		seen.delete(value);
	}
}

function classifyThrown(error: unknown): {
	readonly status: "rejected" | "failed";
	readonly error: StoryboardStepError;
} {
	if (error instanceof BusinessError) {
		return {
			status: "rejected",
			error: { code: error.code, message: error.message },
		};
	}
	if (error instanceof ApiError) {
		return {
			status: error.status < 500 ? "rejected" : "failed",
			error: { code: error.code, message: error.message },
		};
	}
	return {
		status: "failed",
		error: {
			code: error instanceof Error ? error.name : "error",
			message: error instanceof Error ? error.message : String(error),
		},
	};
}

function attachStep(step: StoryboardStep): void {
	const parent = spanStorage.getStore();
	if (parent) {
		parent.children.push(step);
		return;
	}
	if (!activeScenario) {
		activeScenario = {
			file: "unscoped",
			name: "default",
			startedAt: performance.now(),
			steps: [],
		};
	}
	activeScenario.steps.push(step);
}

export function beginStoryboardScenario(info: {
	readonly file: string;
	readonly name: string;
}): void {
	if (!isStoryboardActive()) return;
	// If a previous scenario was never closed, finalize it first.
	if (activeScenario && activeScenario.steps.length > 0) {
		endStoryboardScenario("unknown");
	}
	activeScenario = {
		file: info.file,
		name: info.name,
		startedAt: performance.now(),
		steps: [],
	};
}

export function endStoryboardScenario(
	status: "passed" | "failed" | "unknown",
): void {
	if (!activeScenario) return;
	const finished = activeScenario;
	activeScenario = undefined;
	if (finished.steps.length === 0) return;
	completedScenarios.push({
		file: finished.file,
		name: finished.name,
		status,
		durationMs: Math.round((performance.now() - finished.startedAt) * 10) / 10,
		steps: finished.steps,
	});
}

export type StepDescriptor = {
	readonly kind: StoryboardStepKind;
	readonly target: string;
	readonly method?: string;
	readonly input?: unknown;
	readonly meta?: Readonly<Record<string, unknown>>;
};

export type StepResultClassification = {
	readonly status: StoryboardStatus;
	readonly error?: StoryboardStepError;
	readonly omitOutput?: boolean;
};

export function traceStoryboardStep<T>(
	descriptor: StepDescriptor,
	fn: () => T,
	classify?: (result: Awaited<T>) => StepResultClassification,
	onThrowStatus?: "rolled_back",
): T {
	const work = fn;
	fn = () =>
		runtimeSpan(
			descriptor.kind,
			descriptor.target,
			work,
			descriptor.method ? { method: descriptor.method } : {},
			(value) => classify?.(value).status,
			onThrowStatus,
		);
	if (!isStoryboardActive()) return fn();

	const startedAt = performance.now();
	const step: StoryboardStep = {
		id: ++stepSeq,
		kind: descriptor.kind,
		target: descriptor.target,
		...(descriptor.method !== undefined ? { method: descriptor.method } : {}),
		status: "ok",
		durationMs: 0,
		...(descriptor.input !== undefined
			? { input: sanitizeValue(descriptor.input) }
			: {}),
		...(descriptor.meta !== undefined
			? { meta: sanitizeValue(descriptor.meta) as Record<string, unknown> }
			: {}),
		children: [],
	};
	attachStep(step);

	const finalizeSuccess = (resolved: Awaited<T>) => {
		step.durationMs = Math.round((performance.now() - startedAt) * 10) / 10;
		const classified = classify?.(resolved);
		step.status = classified?.status ?? "ok";
		if (classified?.error) step.error = classified.error;
		if (!classified?.omitOutput && resolved !== undefined) {
			step.output = sanitizeValue(resolved);
		}
	};

	const finalizeError = (err: unknown) => {
		step.durationMs = Math.round((performance.now() - startedAt) * 10) / 10;
		const info = classifyThrown(err);
		step.status = onThrowStatus ?? info.status;
		step.error = info.error;
	};

	try {
		const result = spanStorage.run(step, fn);
		if (
			result !== null &&
			(typeof result === "object" || typeof result === "function") &&
			typeof (result as unknown as PromiseLike<unknown>).then === "function"
		) {
			return (result as unknown as Promise<Awaited<T>>).then(
				(resolved) => {
					finalizeSuccess(resolved);
					return resolved;
				},
				(err) => {
					finalizeError(err);
					throw err;
				},
			) as T;
		}
		finalizeSuccess(result as Awaited<T>);
		return result;
	} catch (err) {
		finalizeError(err);
		throw err;
	}
}

export function recordStoryboardInstant(entry: {
	readonly kind: StoryboardStepKind;
	readonly target: string;
	readonly method?: string;
	readonly status?: StoryboardStatus;
	readonly input?: unknown;
	readonly output?: unknown;
	readonly meta?: Readonly<Record<string, unknown>>;
}): void {
	if (!isStoryboardActive()) return;
	attachStep({
		id: ++stepSeq,
		kind: entry.kind,
		target: entry.target,
		...(entry.method !== undefined ? { method: entry.method } : {}),
		status: entry.status ?? "ok",
		durationMs: 0,
		...(entry.input !== undefined ? { input: sanitizeValue(entry.input) } : {}),
		...(entry.output !== undefined
			? { output: sanitizeValue(entry.output) }
			: {}),
		...(entry.meta !== undefined
			? { meta: sanitizeValue(entry.meta) as Record<string, unknown> }
			: {}),
		children: [],
	});
}

/** Flush this worker's recorded storyboard scenarios to `TELOS_STORYBOARD_DIR`. */
export function flushStoryboard(): void {
	const dir = storyboardDir();
	if (!dir) return;
	if (activeScenario && activeScenario.steps.length > 0) {
		endStoryboardScenario("unknown");
	}
	if (completedScenarios.length === 0) return;
	try {
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, `${process.pid}.json`),
			JSON.stringify(storyboardSnapshot()),
		);
	} catch {
		// Storyboard recording is best-effort; never fail a test run over it.
	}
}

if (process.env.TELOS_STORYBOARD_DIR) {
	process.on("exit", flushStoryboard);
}
