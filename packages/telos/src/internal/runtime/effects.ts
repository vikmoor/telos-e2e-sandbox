import { AsyncLocalStorage } from "node:async_hooks";

const queries = new AsyncLocalStorage<boolean>();

export function assertWritable(action: string): void {
	if (queries.getStore())
		throw new Error(
			`Query operations cannot ${action}. Move the write to a command.`,
		);
}

/** Query context is inherited by nested readers and module calls. */
export function runOperation<T>(
	mode: "query" | "command" | "raw",
	body: () => Promise<T>,
): Promise<T> {
	if (mode !== "query") assertWritable("invoke command or raw endpoints");
	return mode === "query" ? queries.run(true, body) : body();
}
