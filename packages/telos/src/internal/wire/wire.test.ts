import { describe, expect, it } from "vitest";
import {
	canonicalJson,
	coerceWire,
	validateWire,
	type WireSchema,
} from "./index.ts";

const note: WireSchema = {
	kind: "object",
	properties: {
		id: { schema: { kind: "string" }, optional: false },
		limit: { schema: { kind: "number" }, optional: true },
		archived: { schema: { kind: "boolean" }, optional: true },
		tag: {
			schema: {
				kind: "union",
				variants: [{ kind: "null" }, { kind: "string" }],
			},
			optional: false,
		},
	},
};

describe("validateWire", () => {
	it("accepts a valid object", () => {
		expect(validateWire(note, { id: "a", tag: null })).toEqual([]);
	});
	it("reports missing, mistyped, and unknown fields with paths", () => {
		expect(validateWire(note, { limit: "x", extra: 1 })).toEqual([
			{ path: "$.id", message: "required" },
			{ path: "$.limit", message: "expected number" },
			{ path: "$.tag", message: "required" },
			{ path: "$.extra", message: "unknown field" },
		]);
	});
	it("validates arrays and records recursively", () => {
		const schema: WireSchema = {
			kind: "array",
			items: { kind: "record", values: { kind: "number" } },
		};
		expect(validateWire(schema, [{ a: 1 }, { b: "no" }])).toEqual([
			{ path: "$[1].b", message: "expected number" },
		]);
	});
});

describe("coerceWire", () => {
	it("coerces query-string scalars toward the schema", () => {
		expect(
			coerceWire(note, { id: "a", limit: "10", archived: "true", tag: "null" }),
		).toEqual({
			id: "a",
			limit: 10,
			archived: true,
			tag: null,
		});
	});
	it("leaves values that do not parse for validation to reject", () => {
		expect(coerceWire(note, { id: "a", limit: "abc", tag: "x" })).toEqual({
			id: "a",
			limit: "abc",
			tag: "x",
		});
	});
});

describe("canonicalJson", () => {
	it("sorts keys and drops undefined", () => {
		expect(canonicalJson({ b: 1, a: [{ d: undefined, c: 2 }] })).toBe(
			'{"a":[{"c":2}],"b":1}',
		);
	});
});
