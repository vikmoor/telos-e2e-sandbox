import { AsyncLocalStorage } from "node:async_hooks";

export type BackgroundOptions = {
	/** Defaults to optional for existing commands. */
	readonly mode?: "optional" | "required";
	readonly maxAttempts?: number;
};
export type EnqueueOptions = { readonly key?: string };
export type JobReceipt = { readonly id: string; readonly operation: string };
export type JobStatus = "pending" | "running" | "succeeded" | "failed";
type JobSchedule = {
	readonly schedule?: string;
	readonly scheduledFor?: string;
};
export type Job = JobReceipt &
	JobSchedule & {
		readonly input: unknown;
		readonly traceparent?: string;
		readonly status: JobStatus;
		readonly attempts: number;
		readonly createdAt: number;
		readonly updatedAt: number;
		readonly result?: unknown;
		readonly error?: { readonly code: string; readonly message: string };
	};
export const jobContext = new AsyncLocalStorage<
	JobSchedule & {
		readonly id: string;
		readonly operation: string;
		readonly attempt: number;
	}
>();
/** Available during background execution, including helpers and ports. */
export function currentJob() {
	return jobContext.getStore();
}

export function validateBackground(
	value: unknown,
	mode: string,
): BackgroundOptions | undefined {
	if (value === undefined) return undefined;
	if (
		mode !== "command" ||
		!value ||
		typeof value !== "object" ||
		Array.isArray(value)
	) {
		throw new Error(
			"background must be an options object on a command endpoint.",
		);
	}
	const options = value as Record<string, unknown>;
	if (
		Object.keys(options).some((key) => key !== "maxAttempts" && key !== "mode")
	)
		throw new Error("Unknown background option.");
	if (
		options.mode !== undefined &&
		options.mode !== "optional" &&
		options.mode !== "required"
	)
		throw new Error('background.mode must be "optional" or "required".');
	const maxAttempts = options.maxAttempts ?? 5;
	if (
		!Number.isInteger(maxAttempts) ||
		(maxAttempts as number) < 1 ||
		(maxAttempts as number) > 100
	) {
		throw new Error(
			"background.maxAttempts must be an integer between 1 and 100.",
		);
	}
	return {
		maxAttempts: maxAttempts as number,
		...(options.mode === undefined ? {} : { mode: options.mode }),
	};
}
