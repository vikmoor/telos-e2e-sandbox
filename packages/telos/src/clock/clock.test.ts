import { describe, expect, it } from "vitest";
import { bindResource, resetResources } from "../internal/runtime/index.ts";
import {
	CLOCK_RESOURCE_KEY,
	clock,
	durationMs,
	TEST_EPOCH,
	TestClock,
} from "./index.ts";

describe("TestClock", () => {
	it("starts frozen at the test epoch and moves only when advanced", () => {
		const test = new TestClock();
		expect(test.iso()).toBe(TEST_EPOCH);
		expect(test.iso()).toBe(TEST_EPOCH);
		test.advance("90m");
		expect(test.iso()).toBe("2026-01-01T01:30:00.000Z");
		test.set("2030-06-01T12:00:00Z");
		expect(test.timestamp()).toBe(Date.parse("2030-06-01T12:00:00Z"));
		test.reset();
		expect(test.iso()).toBe(TEST_EPOCH);
	});

	it("parses durations", () => {
		expect(durationMs(250)).toBe(250);
		expect(durationMs("250ms")).toBe(250);
		expect(durationMs("1.5h")).toBe(5_400_000);
		expect(durationMs("2d")).toBe(172_800_000);
		expect(() => durationMs("soon")).toThrow(/Invalid duration/u);
	});

	it("is what the clock handle resolves to once bound", () => {
		const test = new TestClock("2027-01-01T00:00:00Z");
		bindResource(CLOCK_RESOURCE_KEY, test);
		expect(clock.iso()).toBe("2027-01-01T00:00:00.000Z");
		test.advance("1d");
		expect(clock.now().toISOString()).toBe("2027-01-02T00:00:00.000Z");
		resetResources();
		expect(() => clock.now()).toThrow(/not bound/u);
	});
});
