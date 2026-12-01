import { continueTrace, currentTrace, runtimeSpan } from "../trace/index.ts";
import type { FileStorage } from "./storage.ts";

export function tracedStorage(
	store: FileStorage,
	attributes: Record<string, string>,
): FileStorage {
	const call = <T>(
		method: string,
		run: () => Promise<T>,
		extra: Record<string, number> = {},
	) =>
		runtimeSpan(
			"file.storage",
			method,
			run,
			{ ...attributes, ...extra },
			(value) => (value instanceof Response ? String(value.status) : undefined),
		);
	const signRead = store.signRead?.bind(store),
		signUpload = store.signUpload?.bind(store),
		legacy = store.legacy?.bind(store);
	return {
		read: (...args) => call("read", () => store.read(...args)),
		metadata: (...args) => call("metadata", () => store.metadata(...args)),
		put: (...args) =>
			call("put", () => store.put(...args), { bytes: args[1].byteLength }),
		remove: (...args) => call("remove", () => store.remove(...args)),
		async *list(prefix) {
			const iterator = store.list(prefix)[Symbol.asyncIterator]();
			let done = false;
			try {
				while (!done) {
					const item = await call("list.next", () => iterator.next());
					if (item.done) done = true;
					else yield item.value;
				}
			} finally {
				if (!done) await iterator.return?.();
			}
		},
		...(signRead && {
			signRead: (...args: Parameters<NonNullable<FileStorage["signRead"]>>) =>
				call("signRead", () => signRead(...args)),
		}),
		...(signUpload && {
			signUpload: (
				...args: Parameters<NonNullable<FileStorage["signUpload"]>>
			) => call("signUpload", () => signUpload(...args)),
		}),
		...(legacy && {
			legacy: (...args: Parameters<NonNullable<FileStorage["legacy"]>>) =>
				call("legacy", () => legacy(...args)),
		}),
	};
}

export function fileRequest(
	store: FileStorage,
	request: Request,
	operation: string,
	collection: string | undefined,
	run: (
		storage: FileStorage,
		setCollection: (name: string) => void,
	) => Promise<Response>,
) {
	const attributes: Record<string, string> = collection ? { collection } : {};
	return continueTrace(request.headers.get("traceparent"), () =>
		runtimeSpan(
			"file.request",
			operation,
			async () => {
				const response = await run(tracedStorage(store, attributes), (name) => {
					attributes.collection = name;
				});
				const id = currentTrace()?.traceId;
				if (!id) return response;
				const headers = new Headers(response.headers);
				headers.set("X-Telos-Trace-Id", id);
				return new Response(response.body, {
					status: response.status,
					statusText: response.statusText,
					headers,
				});
			},
			attributes,
			(response) => String(response.status),
		),
	);
}
