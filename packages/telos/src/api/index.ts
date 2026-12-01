import { AsyncLocalStorage } from "node:async_hooks";
import { validateTtl } from "../internal/data/types.ts";
import {
	assertDirectExecutionAllowed,
	registerBackgroundHandler,
} from "../internal/runtime/background.ts";
import { recordCoverage } from "../internal/runtime/coverage.ts";
import { runOperation } from "../internal/runtime/effects.ts";
import type { WireSchema } from "../internal/wire/index.ts";
import { type BackgroundOptions, validateBackground } from "../jobs/index.ts";
import { isOutcome, type Outcome } from "../support/index.ts";
import { attachClientContract, type ClientContract } from "./client.ts";
import { ApiError, BusinessError } from "./error.ts";
import {
	applyPolicies,
	type OperationRateLimit,
	type QueryCachePolicy,
} from "./policies.ts";

export {
	type ClientContract,
	type FailureOf,
	failureOf,
	type InputOf,
	type OutputOf,
} from "./client.ts";

import {
	type InferInput,
	type InferOutput,
	issuePath,
	type StandardSchemaV1,
} from "./standard-schema.ts";

export { fail, type Outcome, ok } from "../support/index.ts";
export {
	ApiError,
	type ApiErrorBody,
	type BuiltinApiErrorCode,
} from "./error.ts";
export type {
	InferInput,
	InferOutput,
	StandardSchemaV1,
} from "./standard-schema.ts";

/**
 * `query` reads and `command` writes, both typed JSON. `raw` is an HTTP
 * handler on a `Request` that returns a `Response`: for cookies, redirects,
 * signed webhooks, and anything else JSON cannot express. Raw endpoints are
 * always exposed, get no generated client, and cannot be called in-process.
 */
export type ApiMode = "query" | "command" | "raw";
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** One declared failure kind: its HTTP status and an optional default message. */
export type ApiErrorSpec =
	| number
	| { readonly status: number; readonly message?: string };

/** Declared failure kinds: an HTTP status table, or a plain domain list for unexposed operations. */
export type ApiErrorsOption =
	| Readonly<Record<string, ApiErrorSpec>>
	| readonly string[];

export const TYPE_CONTRACT: unique symbol = Symbol.for("telos.type");

/**
 * A zero-runtime TypeScript type contract that also satisfies Standard Schema
 * as a passthrough, so `type<T>()` works in `input` and `output` without
 * pulling a validation library into pure domain modules.
 */
export interface TypeContract<T> extends StandardSchemaV1<T, T> {
	readonly [TYPE_CONTRACT]: true;
}

const passthroughValidate = (value: unknown) => ({ value });

export function type<T>(): TypeContract<T> {
	return Object.freeze({
		[TYPE_CONTRACT]: true as const,
		"~standard": Object.freeze({
			version: 1 as const,
			vendor: "telos",
			validate: passthroughValidate,
		}),
	}) as TypeContract<T>;
}

export function isTypeContract(value: unknown): value is TypeContract<unknown> {
	return typeof value === "object" && value !== null && TYPE_CONTRACT in value;
}

export const UNIMPLEMENTED: unique symbol = Symbol.for("telos.unimplemented");

/** Placeholder handler or port adapter factory for design-first contracts. */
export type Unimplemented = (() => Promise<never>) & {
	readonly [UNIMPLEMENTED]: true;
};

export function unimplemented(note?: string): Unimplemented {
	const stub = (async () => {
		throw new ApiError(
			"unimplemented",
			note
				? `Not implemented: ${note}`
				: "This operation is not implemented yet.",
			{ status: 501 },
		);
	}) as Unimplemented;
	Object.defineProperty(stub, UNIMPLEMENTED, { value: true });
	return stub;
}

export function isUnimplemented(value: unknown): value is Unimplemented {
	return typeof value === "function" && UNIMPLEMENTED in value;
}

/** Declarative idempotency contract on a command endpoint. */
export type ApiIdempotencySpec = {
	/** Required string field in the request carrying the caller's idempotency key. */
	readonly key: string;
	/**
	 * Stable business operation identifier for the idempotency ledger.
	 * Defaults to the endpoint address (e.g. `"shop.placeOrder"`); set explicitly
	 * to preserve retry keys across module moves or endpoint renames.
	 */
	readonly operation?: string;
};

type ActiveIdempotency = {
	readonly operation: string | undefined;
	readonly keyField: string;
	readonly key: unknown;
	readonly input: unknown;
};

const activeIdempotency = new AsyncLocalStorage<ActiveIdempotency>();

/**
 * Read the active command's declarative `idempotency` contract as options ready
 * for `db.unitOfWork(currentIdempotency(), async () => ...)`. Optionally pass
 * a custom `payload` to narrow the conflict-detection input.
 */
export function currentIdempotency(payload?: unknown): {
	readonly idempotency: {
		readonly operation: string;
		readonly key: string;
		readonly input: unknown;
	};
} {
	const current = activeIdempotency.getStore();
	if (!current) {
		throw new Error(
			"currentIdempotency() requires an active command handler declared with `idempotency: { key }`.",
		);
	}
	if (!current.operation) {
		throw new Error(
			"currentIdempotency() could not determine the operation name. Set `idempotency.operation` or invoke through a registered endpoint.",
		);
	}
	if (typeof current.key !== "string" || !current.key.trim()) {
		throw new Error(
			`Idempotency key field "${current.keyField}" must be a non-empty string.`,
		);
	}
	return {
		idempotency: {
			operation: current.operation,
			key: current.key,
			input: payload === undefined ? current.input : payload,
		},
	};
}

export type ApiOptions = {
	readonly cache?: QueryCachePolicy;
	readonly rateLimit?: OperationRateLimit;
	readonly background?: BackgroundOptions;
	/** Declarative idempotency key (commands only). Requires `idempotencyConflict` in `errors`. */
	readonly idempotency?: ApiIdempotencySpec;
	readonly http?: { readonly method: HttpMethod; readonly path: string };
	/**
	 * Failure kinds this endpoint may return via `fail(kind)`. Exposed endpoints
	 * map each kind to an HTTP status; unexposed endpoints may pass a plain list
	 * of domain failure kinds.
	 */
	readonly errors?: ApiErrorsOption;
	/**
	 * A Standard Schema (Zod, Valibot, ArkType, ...) or `type<T>()` for the
	 * request. The compiler takes the wire contract from the input type; real
	 * Standard Schemas also run refinements on HTTP and in-process calls alike.
	 */
	readonly input?: StandardSchemaV1;
	/**
	 * Optional explicit response contract via `type<T>()`. Anchors the public
	 * output type independently of the handler body so contracts survive refactors
	 * and `unimplemented()` stubs.
	 */
	readonly output?: TypeContract<unknown>;
};

/** The value callers receive: the `ok` payload of an Outcome, or the plain return type. */
export type Unwrap<R> = [R] extends [Outcome<infer T, string>] ? T : R;

export const API_META: unique symbol = Symbol.for("telos.api");

// biome-ignore lint/suspicious/noConfusingVoidType: void marks a handler that takes no input
type Callable<I, O> = [I] extends [void]
	? () => Promise<O>
	: (input: I) => Promise<O>;

type DeclaredKinds<O> = O extends { readonly errors?: infer E }
	? E extends readonly (infer K extends string)[]
		? K
		: Extract<keyof NonNullable<E>, string>
	: never;

type DeclaredOutput<O, R> = O extends {
	readonly output: TypeContract<infer Out>;
}
	? Out
	: Unwrap<R>;

// Capturing literal error keys must not silently admit misspelled option keys.
type DeclarationOptions<O extends ApiOptions> = O &
	Record<Exclude<keyof O, keyof ApiOptions>, never>;

export type ApiEndpoint<
	I = unknown,
	O = unknown,
	K extends string = string,
> = Callable<I, O> &
	ClientContract<I, O, K> & {
		readonly [API_META]: ApiOptions & { readonly mode: ApiMode };
	};

// biome-ignore lint/suspicious/noExplicitAny: variance-erasing bound for generic endpoint parameters
export type AnyApiEndpoint = ((input: any) => Promise<unknown>) & {
	readonly [API_META]: ApiOptions & { readonly mode: ApiMode };
};

function normalizeErrors(
	errors: ApiOptions["errors"],
	expose?: true,
): Readonly<Record<string, { status: number; message?: string }>> {
	const out: Record<string, { status: number; message?: string }> = {};
	if (Array.isArray(errors)) {
		if (expose) {
			throw new Error(
				"An exposed operation must map each error kind to an HTTP status.",
			);
		}
		for (const kind of errors) {
			if (typeof kind !== "string" || !/^[a-zA-Z][a-zA-Z0-9]*$/u.test(kind)) {
				throw new Error(
					`Error kind "${String(kind)}" must be an identifier such as "noteNotFound".`,
				);
			}
			if (kind in out) {
				throw new Error(`Duplicate error kind "${kind}".`);
			}
			out[kind] = { status: 422 };
		}
		return out;
	}
	for (const [kind, spec] of Object.entries(errors ?? {})) {
		if (!/^[a-zA-Z][a-zA-Z0-9]*$/u.test(kind)) {
			throw new Error(
				`Error kind "${kind}" must be an identifier such as "noteNotFound".`,
			);
		}
		const status = typeof spec === "number" ? spec : spec.status;
		if (!Number.isInteger(status) || status < 400 || status > 599) {
			throw new Error(
				`Error kind "${kind}" must map to a 4xx or 5xx status, got ${status}.`,
			);
		}
		out[kind] =
			typeof spec === "number"
				? { status }
				: { status, ...(spec.message ? { message: spec.message } : {}) };
	}
	return out;
}

function humanize(kind: string): string {
	const spaced = kind.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").toLowerCase();
	return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

type CommandOptions = ApiOptions & { readonly cache?: never };
interface OperationFactory<Allowed extends ApiOptions = ApiOptions> {
	<R>(handler: () => Promise<R>): ApiEndpoint<void, Unwrap<R>, never>;
	<I, R>(handler: (input: I) => Promise<R>): ApiEndpoint<I, Unwrap<R>, never>;
	<S extends StandardSchemaV1, R, const O extends Allowed = Allowed>(
		options: DeclarationOptions<O> & { readonly input: S },
		handler: (input: InferOutput<S>) => Promise<R>,
	): ApiEndpoint<InferInput<S>, DeclaredOutput<O, R>, DeclaredKinds<O>>;
	<R, const O extends Allowed = Allowed>(
		options: DeclarationOptions<O> & { readonly input?: never },
		handler: () => Promise<R>,
	): ApiEndpoint<void, DeclaredOutput<O, R>, DeclaredKinds<O>>;
	<I, R, const O extends Allowed = Allowed>(
		options: DeclarationOptions<O> & { readonly input?: never },
		handler: (input: I) => Promise<R>,
	): ApiEndpoint<I, DeclaredOutput<O, R>, DeclaredKinds<O>>;
}

/** Declare a read-only operation. */
export const query = declareOperation.bind(null, "query") as OperationFactory;
/** Declare an operation that can write state. */
export const command = declareOperation.bind(
	null,
	"command",
) as OperationFactory<CommandOptions>;
/** Declare an HTTP handler that owns the full request and response. */
export function rawHttp(
	options: { readonly http: NonNullable<ApiOptions["http"]> },
	handler: (request: Request) => Promise<Response>,
): ApiEndpoint<Request, Response, never> {
	return declareOperation("raw", options, handler) as ApiEndpoint<
		Request,
		Response,
		never
	>;
}

// biome-ignore lint/suspicious/noExplicitAny: public overloads constrain handler inputs
type OperationHandler = (input: any) => Promise<unknown>;

function declareOperation(
	mode: ApiMode,
	optionsOrHandler: ApiOptions | OperationHandler,
	explicitHandler?: OperationHandler,
): AnyApiEndpoint {
	const handler =
		typeof optionsOrHandler === "function" ? optionsOrHandler : explicitHandler;
	if (!handler) throw new Error("An operation requires a handler.");
	const options =
		typeof optionsOrHandler === "function" ? {} : optionsOrHandler;
	if (options.http && (!options.http.method || !options.http.path))
		throw new Error("An HTTP route requires a method and path.");
	if (
		mode === "raw" &&
		(!options.http ||
			options.input ||
			options.output ||
			options.errors ||
			options.idempotency)
	)
		throw new Error(
			"rawHttp requires an HTTP route and handles the Request itself.",
		);
	if (options.idempotency) {
		if (mode !== "command") {
			throw new Error("Idempotency is only supported on command endpoints.");
		}
		if (!options.idempotency.key.trim()) {
			throw new Error("Idempotency key field name must not be empty.");
		}
		if (
			options.idempotency.operation !== undefined &&
			!options.idempotency.operation.trim()
		) {
			throw new Error("Idempotency operation name must not be empty.");
		}
	}
	if (
		options.cache &&
		(mode !== "query" ||
			options.cache.store?.kind !== "cache" ||
			(options.cache.scope !== "public" &&
				typeof options.cache.scope !== "function"))
	)
		throw new Error(
			"Query caching requires a cache, a positive integer TTL and a public or authenticated scope.",
		);
	if (options.cache) validateTtl(options.cache.ttlSeconds);
	if (
		options.rateLimit &&
		(mode === "raw" ||
			options.rateLimit.limiter?.kind !== "rateLimit" ||
			(options.rateLimit.scope !== undefined &&
				typeof options.rateLimit.scope !== "function"))
	)
		throw new Error(
			"An operation rate limit requires a rateLimit declaration and an optional scope callback.",
		);
	validateBackground(options.background, mode);
	if (options.background?.mode === "required" && options.http)
		throw new Error(
			"A command with background.mode required cannot expose a direct HTTP route. Use a separate endpoint that enqueues it.",
		);
	const errors = normalizeErrors(
		options.errors,
		options.http ? true : undefined,
	);
	const schema = options.input;
	const run = async (value: unknown) => {
		const runHandler = () => handler(value);
		let result: unknown;
		if (options.idempotency) {
			const spec = options.idempotency;
			const address = (endpoint as unknown as Record<symbol, unknown>)[
				Symbol.for("telos.endpoint.address")
			];
			const operation =
				spec.operation ?? (typeof address === "string" ? address : undefined);
			const record =
				value && typeof value === "object" && !Array.isArray(value)
					? (value as Record<string, unknown>)
					: {};
			const businessInput: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(record)) {
				if (k !== spec.key) businessInput[k] = v;
			}
			result = await activeIdempotency.run(
				{
					operation,
					keyField: spec.key,
					key: record[spec.key],
					input: businessInput,
				},
				runHandler,
			);
		} else {
			result = await runHandler();
		}
		if (!isOutcome(result)) return result;
		if (result.ok) return result.value;
		const spec = errors[result.kind];
		if (!spec) {
			throw new Error(
				`Endpoint returned undeclared failure kind "${result.kind}". Add it to the operation errors table.`,
			);
		}
		const address = (endpoint as unknown as Record<symbol, unknown>)[
			Symbol.for("telos.endpoint.address")
		];
		if (typeof address === "string")
			recordCoverage("error", `${address}.${result.kind}`);
		throw new BusinessError(
			result.kind,
			result.message ?? spec.message ?? humanize(result.kind),
			{
				status: spec.status,
				details: result.details,
			},
		);
	};
	const invoke = (input?: unknown) =>
		runOperation(mode, async () => {
			const value = await validateApiInput(schema, input);
			return options.cache || options.rateLimit
				? applyPolicies(endpoint, options, value, () => run(value))
				: run(value);
		});
	const endpoint = (async (input?: unknown) => {
		assertDirectExecutionAllowed(options.background);
		return invoke(input);
	}) as AnyApiEndpoint;
	registerBackgroundHandler(endpoint, invoke);
	attachClientContract(endpoint, Object.keys(errors));
	Object.defineProperty(endpoint, API_META, {
		value: Object.freeze({ ...options, mode, errors }),
		enumerable: false,
	});
	return endpoint;
}

/** Validate refinements without invoking the handler. Callers persist the original wire input. */
export async function validateApiInput(
	schema: StandardSchemaV1 | undefined,
	input: unknown,
): Promise<unknown> {
	if (!schema || isTypeContract(schema)) return input;
	const checked = await schema["~standard"].validate(input);
	if (checked.issues)
		throw new ApiError("bad_request", "Invalid request", {
			details: checked.issues.map((issue) => ({
				path: issuePath(issue.path),
				message: issue.message,
			})),
		});
	return checked.value;
}

export function isApiEndpoint(value: unknown): value is AnyApiEndpoint {
	return typeof value === "function" && API_META in value;
}

/** The compiled, serializable description of one endpoint. */
export type ApiContract = {
	readonly cache?: {
		readonly store: string;
		readonly ttlSeconds: number;
		readonly scope: "public" | "scoped";
	};
	readonly rateLimit?: {
		readonly limiter: string;
		readonly scope: "app" | "scoped";
	};
	readonly address: string;
	readonly module: string;
	readonly name: string;
	readonly mode: ApiMode;
	readonly background?: BackgroundOptions;
	readonly idempotency?: {
		readonly key: string;
		readonly operation: string;
	};
	readonly expose: boolean;
	readonly method?: HttpMethod;
	readonly path?: string;
	readonly request?: WireSchema;
	readonly response?: WireSchema;
	/** True when a Standard Schema refines the request beyond its wire shape. */
	readonly refined?: true;
	/** Declared failure kinds and their statuses, when the handler returns an Outcome. */
	readonly errors?: Readonly<
		Record<string, { readonly status: number; readonly message?: string }>
	>;
	readonly fingerprint: string;
	/** Request-only compatibility hash for durable background jobs (excludes HTTP/error/maxAttempts metadata). */
	readonly jobFingerprint?: string;
};
