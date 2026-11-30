import { AsyncLocalStorage } from "node:async_hooks";

const responses = new AsyncLocalStorage<{
	headers: Headers;
	active: boolean;
}>();

/** Internal HTTP boundary. Headers are only applied if the endpoint succeeds. */
export async function withResponseHeaders<T>(
	headers: Headers,
	body: () => Promise<T>,
): Promise<T> {
	const scope = { headers, active: true };
	try {
		return await responses.run(scope, body);
	} finally {
		scope.active = false;
	}
}

/**
 * Set a successful HTTP response header without switching to a raw endpoint.
 * Nested calls share the active response. Outside HTTP (or after completion),
 * this is a no-op. A failed endpoint discards the headers it collected.
 */
export function setResponseHeader(name: string, value: string): void {
	const scope = responses.getStore();
	if (scope?.active) scope.headers.set(name, value);
}

/** Append rather than replace a header, notably for multiple Set-Cookie values. */
export function appendResponseHeader(name: string, value: string): void {
	const scope = responses.getStore();
	if (scope?.active) scope.headers.append(name, value);
}
