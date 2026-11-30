import { AsyncLocalStorage } from "node:async_hooks";

export { appendResponseHeader, setResponseHeader } from "./response.ts";

/** The active HTTP request. Nested in-process calls inherit it; absent outside a request scope. */
export type IncomingRequest = {
	readonly method: string;
	readonly path: string;
	readonly headers: Headers;
};

const requests = new AsyncLocalStorage<IncomingRequest>();

/** Run `fn` with `request` as the current request. Called by the HTTP surface; tests may call it to simulate a request. */
export function withRequest<T>(
	request: IncomingRequest,
	fn: () => Promise<T>,
): Promise<T> {
	return requests.run(request, fn);
}

/**
 * The HTTP request the current endpoint is serving, or undefined when the
 * endpoint is outside an HTTP scope. Nested in-process calls inherit it. Read headers
 * such as Authorization here, never from handler input.
 */
export function currentRequest(): IncomingRequest | undefined {
	return requests.getStore();
}

/** The bearer token of the current request, if the Authorization header carries one. */
export function bearerToken(): string | undefined {
	const header = currentRequest()?.headers.get("authorization");
	const match = header ? /^Bearer\s+(.+)$/iu.exec(header.trim()) : null;
	return match?.[1]?.trim() || undefined;
}
