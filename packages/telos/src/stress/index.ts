import { channel } from "node:diagnostics_channel";
import { setTimeout as sleep } from "node:timers/promises";
import type { RunningApp } from "../internal/host/index.ts";
import { currentTrace, runtimeSpan } from "../trace/index.ts";

type Workload =
	| { burst: number; rate?: never; durationMs?: never }
	| { rate: number; durationMs: number; burst?: never; maxInFlight?: number };
type Context = { app: RunningApp; index: number };
type Scenario<T> = Workload & {
	workers?: boolean;
	/** Fail the scenario when its observed p95 invocation latency exceeds this limit. */
	maxP95Ms?: number;
	drainTimeoutMs?: number;
	setup?: (app: RunningApp) => Promise<void>;
	run: (context: Context) => Promise<T>;
	outcome?: (result: T) => "accepted" | "denied";
	expectedError?: (error: unknown) => boolean;
	settle?: (results: readonly T[], app: RunningApp) => Promise<void>;
	verify?: (results: readonly T[], app: RunningApp) => void | Promise<void>;
};
type Span = {
	signal: string;
	traceId: string;
	kind: string;
	target: string;
	durationMs: number;
	status: string;
	attributes?: { queueDelayMs?: number; attempt?: number; method?: string };
};
type Attempt = {
	index: number;
	traceId: string;
	ms: number;
	outcome: "accepted" | "denied" | "error";
};
function summary(values: number[]) {
	const ordered = [...values].sort((a, b) => a - b);
	const percentile = (p: number) =>
		ordered[Math.ceil(p * ordered.length) - 1] ?? null;
	return {
		count: values.length,
		p50: percentile(0.5),
		p95: percentile(0.95),
		p99: percentile(0.99),
	};
}
function positive(value: number, label: string) {
	if (!Number.isSafeInteger(value) || value < 1)
		throw new Error(`${label} must be a positive integer.`);
}

/** Poll runnable work during load and honor retry delays while draining the tail. */
function startWorkers(app: RunningApp, timeoutMs: number) {
	let stopping = false,
		deadline = Infinity;
	const completion = (async () => {
		while (!stopping) {
			const jobs =
				(await app.jobs?.drain({ tickSchedules: false, maxJobs: 8 })) ?? 0;
			const events = (await app.events?.drain({ maxDeliveries: 8 })) ?? 0;
			if (deadline !== Infinity && !jobs && !events) {
				const queues = (await app.events?.summary()) ?? [];
				if (
					queues.some((q) => q.status === "failed") ||
					(await app.jobs?.list("failed", 1))?.length
				)
					throw new Error("A background job or event delivery failed.");
				if (
					!queues.length &&
					!(await app.jobs?.list("pending", 1))?.length &&
					!(await app.jobs?.list("running", 1))?.length
				)
					return;
			}
			if (performance.now() >= deadline)
				throw new Error("Timed out waiting for the worker backlog.");
			await sleep(jobs || events ? 0 : 5);
		}
	})().then(
		() => undefined,
		(error: unknown) =>
			error instanceof Error ? error : new Error(String(error)),
	);
	return {
		async finish() {
			deadline = performance.now() + timeoutMs;
			const error = await completion;
			if (error) throw error;
		},
		async stop() {
			stopping = true;
			await completion;
		},
	};
}

export function stress<T>(name: string, scenario: Scenario<T>) {
	return {
		kind: "stress" as const,
		name,
		async execute(
			app: RunningApp,
			overrides: { rate?: number; durationMs?: number } = {},
		) {
			if (!name.trim()) throw new Error("A stress scenario needs a name.");
			if (
				scenario.maxP95Ms !== undefined &&
				(!Number.isFinite(scenario.maxP95Ms) || scenario.maxP95Ms < 0)
			)
				throw new Error("maxP95Ms must be a finite nonnegative number.");
			const fixed = scenario.burst === undefined;
			if (
				!fixed &&
				(overrides.rate !== undefined || overrides.durationMs !== undefined)
			)
				throw new Error(
					"Rate and duration overrides require a fixed-rate scenario.",
				);
			const rate = overrides.rate ?? scenario.rate ?? 0;
			const duration = overrides.durationMs ?? scenario.durationMs ?? 0;
			const limit = fixed ? (scenario.maxInFlight ?? Infinity) : Infinity;
			if (fixed) {
				positive(rate, "rate");
				positive(duration, "durationMs");
				if (limit !== Infinity) positive(limit, "maxInFlight");
			}
			const planned = scenario.burst ?? Math.ceil((rate * duration) / 1000);
			positive(planned, "planned starts");
			const drainTimeout = scenario.drainTimeoutMs ?? 30_000;
			positive(drainTimeout, "drainTimeoutMs");
			await scenario.setup?.(app);
			const retained = new Map<string, Span[]>();
			let representative: Attempt | undefined;
			const attempts: Attempt[] = [],
				results = new Map<number, T>(),
				pending = new Set<Promise<void>>();
			const counters = new Map<string, number>(),
				ids = new Set<string>();
			const groups = new Map<string, number[]>(),
				queues = new Map<string, number[]>();
			let retries = 0;
			const onSpan = (record: unknown) => {
				const span = record as Span;
				if (!ids.has(span.traceId)) return;
				retained.get(span.traceId)?.push(span);

				const key = [span.kind, span.target, span.attributes?.method]
					.filter(Boolean)
					.join("/");
				const durations = groups.get(key) ?? [];
				durations.push(span.durationMs);
				groups.set(key, durations);
				if (span.attributes?.queueDelayMs !== undefined) {
					const waits = queues.get(key) ?? [];
					waits.push(span.attributes.queueDelayMs);
					queues.set(key, waits);
				}
				if ((span.attributes?.attempt ?? 0) > 1) retries++;
			};
			const onCounter = (record: unknown) => {
				if (!ids.has(currentTrace()?.traceId ?? "")) return;
				const metric = record as {
					operation: string;
					kind: string;
					resource: string;
					decision: string;
					delta: number;
				};
				const key = [
					metric.operation,
					metric.kind,
					metric.resource,
					metric.decision,
				].join("/");
				counters.set(key, (counters.get(key) ?? 0) + metric.delta);
			};
			const spanChannel = channel("telos.trace.span"),
				counterChannel = channel("telos.telemetry.counter");
			spanChannel.subscribe(onSpan);
			counterChannel.subscribe(onCounter);
			const workers = scenario.workers
				? startWorkers(app, drainTimeout)
				: undefined;
			const start = performance.now();
			let missedDeadline = 0,
				missedConcurrency = 0;
			function launch(index: number) {
				const work = runtimeSpan(
					"stress",
					name,
					async () => {
						const traceId = currentTrace()?.traceId ?? "";
						ids.add(traceId);
						retained.set(traceId, []);
						const began = performance.now();
						let outcome: Attempt["outcome"] = "error";
						try {
							const value = await scenario.run({ index, app });
							outcome = scenario.outcome?.(value) ?? "accepted";
							results.set(index, value);
						} catch (error) {
							if (scenario.expectedError?.(error)) outcome = "denied";
						} finally {
							const attempt = {
								index,
								traceId,
								ms: performance.now() - began,
								outcome,
							};
							attempts.push(attempt);
							if (
								!representative ||
								(scenario.maxP95Ms !== undefined
									? attempt.ms > representative.ms
									: representative.outcome !== "error" &&
										(outcome === "error" || attempt.ms > representative.ms))
							) {
								if (representative) retained.delete(representative.traceId);
								representative = attempt;
							} else retained.delete(traceId);
						}
						return outcome;
					},
					{ index },
					(outcome) => outcome,
				).then(() => {});
				pending.add(work);
				void work.then(
					() => pending.delete(work),
					() => pending.delete(work),
				);
			}
			try {
				if (!fixed) {
					for (let i = 0; i < planned; i++) launch(i);
				} else {
					const interval = 1000 / rate;
					for (let i = 0; i < planned; ) {
						const elapsed = performance.now() - start;
						if (elapsed >= duration) {
							missedDeadline += planned - i;
							break;
						}
						const due = Math.floor(elapsed / interval);
						if (due < i) {
							await sleep(Math.max(1, i * interval - elapsed));
							continue;
						}
						missedDeadline += due - i;
						i = due;
						if (pending.size >= limit) missedConcurrency++;
						else launch(i);
						i++;
					}
					const remaining = duration - (performance.now() - start);
					if (remaining > 0) await sleep(remaining);
				}
				const trafficStoppedAt = performance.now();
				await Promise.all(pending);
				const completedAt = performance.now();
				const values = [...results].sort(([a], [b]) => a - b).map(([, v]) => v);
				let verificationError: string | undefined,
					backlogDrainMs: number | null = null;
				try {
					if (workers || scenario.settle) {
						await workers?.finish();
						await scenario.settle?.(values, app);
						backlogDrainMs = performance.now() - trafficStoppedAt;
					}
					await scenario.verify?.(values, app);
				} catch (error) {
					verificationError =
						error instanceof Error ? error.message : String(error);
				}
				const summarize = (m: Map<string, number[]>) =>
					Object.fromEntries([...m].map(([k, v]) => [k, summary(v)]));
				const outcomes = { accepted: 0, denied: 0, error: 0 };
				for (const attempt of attempts) outcomes[attempt.outcome]++;
				const latencyMs = summary(attempts.map((a) => a.ms));
				const latencyPassed =
					scenario.maxP95Ms === undefined ||
					(latencyMs.p95 !== null && latencyMs.p95 <= scenario.maxP95Ms);
				return {
					report: {
						name,
						passed:
							latencyPassed &&
							verificationError === undefined &&
							!outcomes.error &&
							!missedDeadline &&
							!missedConcurrency,
						planned,
						started: attempts.length,
						missedDeadline,
						missedConcurrency,
						requestedPerSecond: fixed ? rate : null,
						achievedStartsPerSecond: fixed
							? (attempts.length * 1000) / duration
							: null,
						completedPerSecond:
							(attempts.length * 1000) / Math.max(1, completedAt - start),
						outcomes,
						latencyMs,
						maxP95Ms: scenario.maxP95Ms ?? null,
						spansMs: summarize(groups),
						queueDelayMs: summarize(queues),
						retries,
						backlogDrainMs,
						policyDecisions: Object.fromEntries(counters),
						representativeTraceId: representative?.traceId,
						verificationError,
						attempts: attempts.sort((a, b) => a.index - b.index),
					},
					spans: retained.get(representative?.traceId ?? "") ?? [],
				};
			} finally {
				await Promise.allSettled(pending);
				await workers?.stop();
				spanChannel.unsubscribe(onSpan);
				counterChannel.unsubscribe(onCounter);
			}
		},
	};
}
