import {
	attachClientContract,
	type ClientContract,
	type FailureOf,
	type InputOf,
	type OutputOf,
} from "../api/client.ts";
import { ApiError } from "../api/error.ts";
import type { ApiContract } from "../api/index.ts";

export {
	type FailureOf,
	failureOf,
	type InputOf,
	type OutputOf,
} from "../api/client.ts";
export { ApiError } from "../api/error.ts";

type HeadersInput = NonNullable<RequestInit["headers"]>;
export type BrowserHeaders =
	| HeadersInput
	| (() => HeadersInput | Promise<HeadersInput>);

export type BrowserRequestOptions = {
	readonly headers?: HeadersInput;
	readonly signal?: AbortSignal;
};

export type BrowserFetch = (
	input: string,
	init: RequestInit,
) => Promise<Response>;

export type BrowserApiOptions = {
	/** Prefix for every request, such as `/api` behind a proxy or a full origin. Default: same origin, no prefix. */
	readonly baseUrl?: string;
	/** Replacement for the global fetch, for tests or custom transports. */
	readonly fetch?: BrowserFetch;
	/** Sent with every request. */
	readonly headers?: BrowserHeaders;
};

let configuration: BrowserApiOptions = {};

/** Configure the generated browser clients once at application startup. */
export function configureBrowserApi(options: BrowserApiOptions): void {
	configuration = { ...options };
}

function queryValue(value: unknown): string {
	return value === null || typeof value === "object"
		? JSON.stringify(value)
		: String(value);
}

/** Build the request for one exposed endpoint: path params in the path, the rest as query or JSON body. */
export function browserRequest(
	contract: ApiContract,
	input: unknown,
): { readonly path: string; readonly init: RequestInit } {
	if (!contract.method || !contract.path) {
		throw new Error(`Endpoint ${contract.address} is not exposed over HTTP.`);
	}
	const fields = { ...((input ?? {}) as Record<string, unknown>) };
	const path = contract.path.replace(/:([^/]+)/gu, (_match, name: string) => {
		const value = fields[name];
		delete fields[name];
		return encodeURIComponent(String(value));
	});
	if (contract.method === "GET") {
		const query = new URLSearchParams();
		for (const [key, value] of Object.entries(fields)) {
			if (value !== undefined) query.set(key, queryValue(value));
		}
		const suffix = query.toString();
		return {
			path: suffix ? `${path}?${suffix}` : path,
			init: { method: "GET" },
		};
	}
	const hasBody = Object.keys(fields).length > 0;
	return {
		path,
		init: {
			method: contract.method,
			...(hasBody
				? {
						headers: { "content-type": "application/json" },
						body: JSON.stringify(fields),
					}
				: {}),
		},
	};
}

/** The call signature of an endpoint as seen from the browser. */
export type BrowserClient<T, K extends string = FailureOf<T>> = T extends (
	...args: infer A
) => infer R
	? ((...args: [...A, options?: BrowserRequestOptions]) => R) &
			ClientContract<InputOf<T>, OutputOf<T>, K>
	: never;

/**
 * Create a typed client for one exposed endpoint that talks over HTTP. Error
 * envelopes become ApiError, so `code`, `status`, and `details` match what an
 * in-process caller would see.
 */
export function createBrowserClient<T, K extends string = FailureOf<T>>(
	contract: ApiContract,
	options: BrowserApiOptions = {},
): BrowserClient<T, K> {
	const client = async (
		input?: unknown,
		optionsForCall?: BrowserRequestOptions,
	) => {
		const requestOptions = contract.request
			? optionsForCall
			: (input as BrowserRequestOptions | undefined);
		const active = { ...configuration, ...options };
		requestOptions?.signal?.throwIfAborted();
		const { path, init } = browserRequest(
			contract,
			contract.request ? input : undefined,
		);
		const headers = new Headers(
			typeof active.headers === "function"
				? await active.headers()
				: active.headers,
		);
		new Headers(init.headers).forEach((value, name) => {
			headers.set(name, value);
		});
		new Headers(requestOptions?.headers).forEach((value, name) => {
			headers.set(name, value);
		});
		requestOptions?.signal?.throwIfAborted();
		const transport =
			active.fetch ??
			((url: string, request: RequestInit) => fetch(url, request));
		const response = await transport(`${active.baseUrl ?? ""}${path}`, {
			...init,
			headers,
			...(requestOptions?.signal ? { signal: requestOptions.signal } : {}),
		});
		if (response.status === 204) return undefined;
		const text = await response.text();
		const body: unknown = text ? JSON.parse(text) : undefined;
		if (!response.ok) throw ApiError.fromBody(response.status, body);
		return body;
	};
	attachClientContract(client, Object.keys(contract.errors ?? {}));
	return client as BrowserClient<T, K>;
}

export type { BrowserUpload } from "../files/types.ts";

/** Send bytes directly to the storage destination supplied by an authorized application endpoint. */
export async function uploadFile(
	request: import("../files/types.ts").BrowserUpload,
	file: Blob,
	options: { readonly signal?: AbortSignal } = {},
): Promise<void> {
	let body: Blob | FormData = file;
	let headers: HeadersInput | undefined;
	if (request.method === "POST") {
		const form = new FormData();
		for (const [key, value] of Object.entries(request.fields))
			form.append(key, value);
		form.append("file", file);
		body = form;
	} else {
		headers = request.headers;
	}
	const response = await fetch(request.url, {
		method: request.method,
		body,
		...(headers ? { headers } : {}),
		signal: options.signal ?? null,
		credentials: "omit",
	});
	if (!response.ok)
		throw new Error(`File upload failed with HTTP ${response.status}.`);
	await response.body?.cancel();
}
