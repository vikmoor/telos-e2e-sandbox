import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { type ApiContract, ApiError } from "../../api/index.ts";
import { withRequest } from "../../request/index.ts";
import { withResponseHeaders } from "../../request/response.ts";
import { continueTrace, currentTrace, runtimeSpan } from "../../trace/index.ts";
import { recordCoverage } from "../runtime/coverage.ts";
import { loadEndpoint, logger } from "../runtime/index.ts";
import { execute } from "../runtime/invoke.ts";
import { coerceWire, projectWire, validateWire } from "../wire/index.ts";

export type ExposedRoute = Omit<ApiContract, "expose"> & {
	readonly expose: true;
};

function jsonError(code: string, message: string, details?: unknown) {
	return {
		error: { code, message, ...(details === undefined ? {} : { details }) },
	};
}

/**
 * Build the HTTP surface for exposed endpoints. Path params and the query
 * string are coerced toward the request schema; JSON bodies are merged in for
 * non-GET methods; the merged input is validated before the endpoint runs.
 */
export function createExposedApiSurface(routes: readonly ExposedRoute[]): Hono {
	const app = new Hono();

	app.get("/__telos/health", (c) => c.json({ ok: true }));

	for (const route of routes) {
		if (!route.method || !route.path) {
			throw new Error(
				`Exposed route ${route.address} is missing method or path.`,
			);
		}
		app.on(route.method, route.path, async (c) =>
			continueTrace(c.req.header("traceparent"), () =>
				runtimeSpan(
					"http",
					`${route.method} ${route.path}`,
					async () => {
						const traceId = currentTrace()?.traceId;
						if (traceId) c.header("X-Telos-Trace-Id", traceId);
						const started = performance.now();
						let status = 200;
						try {
							if (route.mode === "raw") {
								recordCoverage("endpoint.http", route.address);
								const endpoint = await loadEndpoint(route.address);
								const response = (await withRequest(
									{
										method: c.req.method,
										path: c.req.path,
										headers: c.req.raw.headers,
									},
									() =>
										runtimeSpan("raw", route.address, () =>
											endpoint(c.req.raw),
										),
								)) as Response;
								status = response.status;
								return response;
							}
							let input: unknown;
							if (route.request) {
								const fromStrings = coerceWire(route.request, {
									...c.req.query(),
									...c.req.param(),
								});
								let body: Record<string, unknown> = {};
								if (route.method !== "GET") {
									const text = await c.req.text();
									if (text.trim() !== "") {
										try {
											const parsed: unknown = JSON.parse(text);
											if (
												typeof parsed !== "object" ||
												parsed === null ||
												Array.isArray(parsed)
											) {
												throw new ApiError(
													"bad_request",
													"Request body must be a JSON object",
												);
											}
											body = parsed as Record<string, unknown>;
										} catch (error) {
											if (error instanceof ApiError) throw error;
											throw new ApiError(
												"bad_request",
												"Request body is not valid JSON",
											);
										}
									}
								}
								input = {
									...body,
									...(fromStrings as Record<string, unknown>),
								};
								const issues = validateWire(route.request, input);
								if (issues.length > 0) {
									throw new ApiError("bad_request", "Invalid request", {
										details: issues,
									});
								}
							}
							recordCoverage("endpoint.http", route.address);
							const responseHeaders = new Headers();
							const result = await withResponseHeaders(responseHeaders, () =>
								withRequest(
									{
										method: c.req.method,
										path: c.req.path,
										headers: c.req.raw.headers,
									},
									() => execute(route, input),
								),
							);
							// Serialize before applying metadata: serialization failures must not
							// accidentally send success cookies on the error response.
							const payload =
								result === undefined
									? undefined
									: route.response
										? projectWire(route.response, result)
										: result;
							const response =
								payload === undefined ? c.body(null, 204) : c.json(payload);
							status = response.status;
							responseHeaders.forEach((value, name) => {
								if (name !== "set-cookie") response.headers.set(name, value);
							});
							for (const cookie of responseHeaders.getSetCookie())
								response.headers.append("set-cookie", cookie);
							return response;
						} catch (error) {
							if (error instanceof ApiError) {
								status = error.status;
								if (error.retryAfterMs !== undefined)
									c.header(
										"Retry-After",
										String(Math.ceil(error.retryAfterMs / 1000)),
									);
								return c.json(
									error.toJSON(),
									error.status as ContentfulStatusCode,
								);
							}
							status = 500;
							logger.error(
								{ err: error, address: route.address },
								"endpoint failed",
							);
							return c.json(jsonError("internal", "Internal error"), 500);
						} finally {
							logger.info(
								{
									method: route.method,
									path: route.path,
									traceId: currentTrace()?.traceId,
									address: route.address,
									status,
									ms: Math.round(performance.now() - started),
								},
								"request",
							);
						}
					},
					{},
					(response) => String(response.status),
				),
			),
		);
	}

	app.notFound((c) =>
		c.json(
			jsonError("not_found", `No route for ${c.req.method} ${c.req.path}`),
			404,
		),
	);
	return app;
}
