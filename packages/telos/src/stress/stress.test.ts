import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";
import type { RunningApp } from "../internal/host/index.ts";
import { stress } from "./index.ts";

const app = {} as RunningApp;
it("releases a burst and accounts for expected denials, failures, and ordered successes", async () => {
	let release = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let active = 0;
	const result = await stress("burst", {
		burst: 4,
		async run({ index }) {
			if (++active === 4) release();
			await gate;
			if (index === 0) throw new Error("unexpected");
			if (index === 1) throw new Error("expected");
			return index;
		},
		expectedError: (error) =>
			error instanceof Error && error.message === "expected",
		verify: (values) => expect(values).toEqual([2, 3]),
	}).execute(app);
	expect(result.report).toMatchObject({
		passed: false,
		started: 4,
		missedDeadline: 0,
		outcomes: { accepted: 2, denied: 1, error: 1 },
		latencyMs: { count: 4 },
	});
	expect(result.spans).toMatchObject([
		{
			kind: "stress",
			traceId: result.report.attempts[0]?.traceId,
			status: "error",
		},
	]);
});
it("counts fixed-rate starts missed while the concurrency limit is full", async () => {
	const { report } = await stress("arrival rate", {
		rate: 50,
		durationMs: 120,
		maxInFlight: 1,
		async run() {
			await sleep(150);
		},
	}).execute(app);
	expect(report.started).toBe(1);
	expect(report.missedConcurrency).toBeGreaterThan(0);
	expect(
		report.started + report.missedConcurrency + report.missedDeadline,
	).toBe(6);
	expect(report.passed).toBe(false);
});
it("reports invariant failures independently of successful requests", async () => {
	const { report } = await stress("invariant", {
		burst: 1,
		run: async () => 1,
		verify() {
			throw new Error("wrong state");
		},
	}).execute(app);
	expect(report).toMatchObject({
		passed: false,
		verificationError: "wrong state",
		outcomes: { accepted: 1, error: 0 },
	});
});
