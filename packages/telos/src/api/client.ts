import {
	ApiError,
	type BuiltinApiErrorCode,
	isBuiltinApiErrorCode,
} from "./error.ts";

/** Shared by declarations and generated clients; safe to import in browsers. */
export const CLIENT_META: unique symbol = Symbol.for("telos.client");

export type ClientContract<I, O, K extends string = string> = {
	readonly [CLIENT_META]: {
		readonly errors: readonly string[];
		/** Type witness only; no request or response values are stored. */
		readonly types?: {
			readonly input: I;
			readonly output: O;
			readonly failure: K;
		};
	};
};

/** Request type, including for enqueue-only generated clients. */
export type InputOf<T> = T extends ClientContract<infer I, unknown, string>
	? I
	: T extends (...args: infer A) => unknown
		? A extends []
			? // biome-ignore lint/suspicious/noConfusingVoidType: matches no-input endpoint declarations
				void
			: A[0]
		: never;

/** Resolved response type, including for enqueue-only generated clients. */
export type OutputOf<T> = T extends ClientContract<unknown, infer O, string>
	? O
	: T extends (...args: never[]) => infer R
		? Awaited<R>
		: never;

export type FailureOf<T> = T extends ClientContract<unknown, unknown, infer K>
	? K
	: string;

/** Retain declared failure names on a declaration or generated transport. */
export function attachClientContract(
	target: object,
	errors: readonly string[],
): void {
	Object.defineProperty(target, CLIENT_META, {
		value: Object.freeze({ errors: Object.freeze([...errors]) }),
	});
}

/**
 * Narrow an ApiError to this endpoint's declared kinds or a framework code.
 * Unknown errors and undeclared codes return undefined; details remain unknown.
 */
export function failureOf<T>(
	endpoint: T,
	error: unknown,
):
	| (ApiError & { readonly code: FailureOf<T> | BuiltinApiErrorCode })
	| undefined {
	if (!(error instanceof ApiError)) return undefined;
	const metadata = (
		endpoint as Partial<ClientContract<unknown, unknown>> | null
	)?.[CLIENT_META];
	if (
		!isBuiltinApiErrorCode(error.code) &&
		!metadata?.errors.includes(error.code)
	)
		return undefined;
	return error as ApiError & {
		readonly code: FailureOf<T> | BuiltinApiErrorCode;
	};
}
