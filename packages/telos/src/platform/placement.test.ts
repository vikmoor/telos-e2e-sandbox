import { describe, expect, it } from "vitest";
import {
	canonicalJson,
	placementOf,
	providerSpecKey,
	readPlacement,
	sameProviderSpec,
} from "./placement.ts";

describe("canonicalJson", () => {
	it("sorts object keys at every depth and keeps array order", () => {
		expect(canonicalJson({ b: 1, a: { d: [3, 1], c: null } })).toBe(
			'{"a":{"c":null,"d":[3,1]},"b":1}',
		);
		expect(canonicalJson({ list: [2, 1] })).not.toBe(
			canonicalJson({ list: [1, 2] }),
		);
	});
});

describe("providerSpecKey", () => {
	it("is the same for the same options in any order, and differs for different options", () => {
		const one = { aws: { region: "us-east-2", connection: "production" } };
		const two = { aws: { connection: "production", region: "us-east-2" } };
		expect(providerSpecKey(one)).toBe(providerSpecKey(two));
		expect(sameProviderSpec(one, two)).toBe(true);
		expect(
			sameProviderSpec(one, {
				aws: { region: "us-east-1", connection: "production" },
			}),
		).toBe(false);
	});
});

describe("placementOf", () => {
	it("reads the provider, connection, region, and options of exactly one provider", () => {
		expect(
			placementOf({
				neon: { region: "aws-us-east-2", connection: "neon:work" },
			}),
		).toEqual({
			provider: "neon",
			region: "aws-us-east-2",
			connection: "neon:work",
			options: { region: "aws-us-east-2", connection: "neon:work" },
		});
		expect(placementOf({ aws: {} })).toEqual({ provider: "aws", options: {} });
	});

	it("refuses anything but one provider with an object of options, and readPlacement says undefined instead", () => {
		expect(() => placementOf({}, 'Environment "dev" provider')).toThrow(
			'Environment "dev" provider must name exactly one provider',
		);
		expect(() =>
			placementOf({ aws: {}, neon: {} }, 'Environment "dev" provider'),
		).toThrow(/exactly one provider/u);
		expect(() =>
			placementOf({ aws: "x" } as never, 'Environment "dev" provider'),
		).toThrow('Environment "dev" provider: options for aws must be an object.');
		expect(readPlacement({})).toBeUndefined();
		expect(readPlacement(undefined)).toBeUndefined();
		expect(readPlacement({ aws: [] })).toBeUndefined();
	});
});
