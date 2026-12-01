/** Framework-owned error codes. Endpoints add their own through `errors`. */
export type BuiltinApiErrorCode =
	| "bad_request"
	| "unauthorized"
	| "forbidden"
	| "not_found"
	| "conflict"
	| "rate_limited"
	| "unprocessable"
	| "internal";

const STATUS_BY_CODE: Record<BuiltinApiErrorCode, number> = {
	bad_request: 400,
	unauthorized: 401,
	forbidden: 403,
	not_found: 404,
	conflict: 409,
	unprocessable: 422,
	rate_limited: 429,
	internal: 500,
};

export function isBuiltinApiErrorCode(
	code: string,
): code is BuiltinApiErrorCode {
	return Object.hasOwn(STATUS_BY_CODE, code);
}

export type ApiErrorBody = {
	readonly error: {
		readonly code: string;
		readonly message: string;
		readonly details?: unknown;
	};
};

/**
 * An error that maps to a stable HTTP status and JSON body. Thrown by
 * endpoints on the server and rebuilt from the envelope by browser clients,
 * so callers on both sides see the same `code`, `status`, and `details`.
 * Dependency-free so it can ship to browsers.
 */
export class ApiError extends Error {
	readonly code: string;
	readonly status: number;
	readonly details: unknown;

	constructor(
		code: string,
		message: string,
		options: { readonly status?: number; readonly details?: unknown } = {},
	) {
		super(message);
		this.name = "ApiError";
		this.code = code;
		this.status =
			options.status ??
			(isBuiltinApiErrorCode(code) ? STATUS_BY_CODE[code] : 500);
		this.details = options.details;
	}

	get retryAfterMs(): number | undefined {
		if (this.code !== "rate_limited") return undefined;
		const ms = (this.details as { retryAfterMs?: unknown } | null)
			?.retryAfterMs;
		return typeof ms === "number" && Number.isFinite(ms) && ms >= 0
			? ms
			: undefined;
	}

	static badRequest(message = "Bad request", details?: unknown): ApiError {
		return new ApiError("bad_request", message, { details });
	}
	static notFound(message = "Not found", details?: unknown): ApiError {
		return new ApiError("not_found", message, { details });
	}
	static conflict(message = "Conflict", details?: unknown): ApiError {
		return new ApiError("conflict", message, { details });
	}
	static unprocessable(message = "Unprocessable", details?: unknown): ApiError {
		return new ApiError("unprocessable", message, { details });
	}

	/** Rebuild from a response envelope. */
	static fromBody(status: number, body: unknown): ApiError {
		const error = (body as Partial<ApiErrorBody> | null)?.error;
		if (
			error &&
			typeof error.code === "string" &&
			typeof error.message === "string"
		) {
			return new ApiError(error.code, error.message, {
				status,
				details: error.details,
			});
		}
		return new ApiError("internal", `Request failed with status ${status}`, {
			status,
		});
	}

	toJSON(): ApiErrorBody {
		return {
			error: {
				code: this.code,
				message: this.message,
				...(this.details === undefined ? {} : { details: this.details }),
			},
		};
	}
}

/** A declared business outcome, regardless of its HTTP status mapping. */
export class BusinessError extends ApiError {}
