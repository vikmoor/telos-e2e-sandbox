import { describe, expect, it } from "vitest";
import {
	type DeploymentFootprint,
	decodeFootprint,
	footprintOutstanding,
	unresolvedAttempt,
} from "./index.ts";

const dev = { kind: "environment", name: "dev" } as const;
const footprint: DeploymentFootprint = {
	target: dev,
	attempt: "r1",
	instances: [],
	at: "2026-11-17T10:00:05.000Z",
};

describe("footprintOutstanding", () => {
	it("is resolved by its own attempt's receipt, or one written after it began", () => {
		const receipt = { stage: "dev", deployedAt: "2026-11-17T10:00:00.000Z" };
		expect(footprintOutstanding(footprint, [receipt])).toBe(true);
		expect(footprintOutstanding(footprint, [{ ...receipt, runId: "r1" }])).toBe(
			false,
		);
		const later = { stage: "dev", deployedAt: "2026-11-17T10:00:06.000Z" };
		expect(footprintOutstanding(footprint, [later])).toBe(false);
		expect(unresolvedAttempt(dev, [footprint], later)).toBeUndefined();
		expect(unresolvedAttempt(dev, [footprint], receipt)).toEqual(footprint);
	});
});

describe("decodeFootprint", () => {
	const ref = { kind: "database", name: "Shop", owner: dev } as const;
	const own = {
		target: dev,
		attempt: "a",
		at: "2026-11-17T10:00:00.000Z",
		instances: [ref],
	};

	it("reads a deploy's and a removal's as stored", () => {
		expect(decodeFootprint(own, "x")).toEqual(own);
		expect(decodeFootprint({ ...own, removal: true }, "x")).toEqual({
			...own,
			removal: true,
		});
	});

	it("reports one it cannot read, rather than dropping it", () => {
		expect(() =>
			decodeFootprint({ ...own, instances: [{ name: "Shop" }] }, "here"),
		).toThrow(
			"The deployment footprint at here cannot be read (the instances it names).",
		);
		expect(() => decodeFootprint({ ...own, target: "dev" }, "here")).toThrow(
			/its target/u,
		);
	});
});
