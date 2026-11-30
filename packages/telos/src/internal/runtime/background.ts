import { ApiError } from "../../api/error.ts";
import type { BackgroundOptions } from "../../jobs/index.ts";

const handlers = new WeakMap<object, (input: unknown) => Promise<unknown>>();

export function registerBackgroundHandler(
	endpoint: object,
	handler: (input: unknown) => Promise<unknown>,
): void {
	handlers.set(endpoint, handler);
}

/** Worker-only entry point; never grants ambient bypass permission to nested calls. */
export function runBackgroundHandler(
	endpoint: object,
	input: unknown,
): Promise<unknown> {
	const handler = handlers.get(endpoint);
	if (!handler) throw new Error("Endpoint has no background handler.");
	return handler(input);
}

export function assertDirectExecutionAllowed(
	background?: BackgroundOptions,
): void {
	if (background?.mode === "required")
		throw new ApiError(
			"queue_required",
			"This command requires queued execution. Use .enqueue() or telos invoke --background.",
			{ status: 409 },
		);
}
