import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import {
	context,
	isSpanContextValid,
	trace as otel,
	metrics as otelMetrics,
	SpanKind,
	SpanStatusCode,
} from "@opentelemetry/api";

type Context = {
	traceId: string;
	spanId: string;
	flags: string;
	operation?: string | undefined;
};
const active = new AsyncLocalStorage<Context>();
const spans = channel("telos.trace.span");
export const currentTrace = () => active.getStore();
export function traceparent() {
	const ctx = currentTrace();
	return ctx && `00-${ctx.traceId}-${ctx.spanId}-${ctx.flags}`;
}
export function continueTrace<T>(header: unknown, fn: () => T): T {
	const match =
		typeof header === "string" &&
		/^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(header);
	const [, traceId, spanId, flags] = match || [];
	if (
		!traceId ||
		!spanId ||
		!flags ||
		/^0+$/.test(traceId) ||
		/^0+$/.test(spanId)
	)
		return fn();
	return active.run({ traceId, spanId, flags }, fn);
}
type Attributes = Readonly<Record<string, string | number>>;
export function runtimeSpan<T>(
	kind: string,
	target: string,
	fn: () => T,
	attributes: Attributes = {},
	classify?: (value: Awaited<T>) => string | undefined,
	failure = "failed",
): T {
	const parent = currentTrace();
	const parentContext = parent
		? otel.setSpanContext(context.active(), {
				traceId: parent.traceId,
				spanId: parent.spanId,
				traceFlags: parseInt(parent.flags, 16),
			})
		: context.active();
	const span = otel.getTracer("telos").startSpan(
		target,
		{
			kind:
				kind === "http" || kind === "file.request"
					? SpanKind.SERVER
					: kind === "runtime.client"
						? SpanKind.CLIENT
						: kind === "subscription" || kind === "job.attempt"
							? SpanKind.CONSUMER
							: SpanKind.INTERNAL,
			attributes: { "telos.kind": kind, ...runtimeAttributes, ...attributes },
		},
		parentContext,
	);
	const sdk = span.spanContext();
	const sdkOwnsSpan =
		isSpanContextValid(sdk) &&
		sdk.spanId !== otel.getSpanContext(parentContext)?.spanId;
	const ctx: Context = {
		traceId: sdkOwnsSpan
			? sdk.traceId
			: (parent?.traceId ?? randomBytes(16).toString("hex")),
		spanId: sdkOwnsSpan ? sdk.spanId : randomBytes(8).toString("hex"),
		flags: sdkOwnsSpan
			? sdk.traceFlags.toString(16).padStart(2, "0")
			: (parent?.flags ?? "01"),
		operation: ["command", "query", "job", "raw"].includes(kind)
			? target
			: parent?.operation,
	};
	const start = Date.now();
	const startedAt = performance.now();
	const finish = (status: string) => {
		span.setAttributes(attributes);
		span.setAttribute("telos.outcome", status);
		if (
			["failed", "error", "rolled_back"].includes(status) ||
			/^5\d\d$/.test(status)
		)
			span.setStatus({ code: SpanStatusCode.ERROR });
		span.end();
		if ((parseInt(ctx.flags, 16) & 1) === 0) return;
		const record = {
			signal: "telos.span",
			...ctx,
			parentSpanId:
				parent?.spanId ?? otel.getSpanContext(parentContext)?.spanId,
			...runtimeAttributes,
			kind,
			target,
			start,
			durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
			status,
			attributes,
		};
		if (spans.hasSubscribers) spans.publish(record);
		if (process.env.TELOS_TRACE_LOG === "1")
			console.info(JSON.stringify(record));
	};
	return active.run(ctx, () => {
		try {
			const value = sdkOwnsSpan
				? context.with(otel.setSpan(parentContext, span), fn)
				: fn();
			if (
				value &&
				typeof (value as unknown as PromiseLike<unknown>).then === "function"
			) {
				return Promise.resolve(value).then(
					(result) => {
						finish(classify?.(result) ?? "ok");
						return result;
					},
					(error) => {
						finish(failure);
						throw error;
					},
				) as T;
			}
			finish(classify?.(value as Awaited<T>) ?? "ok");
			return value;
		} catch (error) {
			finish(failure);
			throw error;
		}
	});
}
export const trace = {
	span: <T>(name: string, fn: () => T) => runtimeSpan("custom", name, fn),
};
let runtimeAttributes: Record<string, string> = {};
export function setTraceRuntime(application: string, runtime: string) {
	runtimeAttributes = { application, runtime };
}
const decisions = otelMetrics
	.getMeter("telos")
	.createCounter("telos.operation.policy.decisions");
const metrics = channel("telos.telemetry.counter");
export function policyDecision(
	kind: "cache" | "rateLimit",
	resource: string,
	operation: string,
	decision: string,
) {
	const record = {
		signal: "telos.counter",
		kind,
		resource,
		operation,
		decision,
		delta: 1,
	};
	decisions.add(1, {
		kind,
		resource,
		operation,
		decision,
		...runtimeAttributes,
	});
	if (metrics.hasSubscribers) metrics.publish(record);
	if (process.env.TELOS_TRACE_LOG === "1") console.info(JSON.stringify(record));
}

const queueDelay = otelMetrics
	.getMeter("telos")
	.createHistogram("telos.worker.queue.delay", {
		unit: "ms",
		description: "Time from a work item's eligibility timestamp to claim",
	});
export function recordQueueDelay(
	kind: "job" | "subscription",
	target: string,
	ms: number,
) {
	queueDelay.record(ms, { kind, target, ...runtimeAttributes });
}
