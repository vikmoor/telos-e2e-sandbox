import { expect, it } from "vitest";
import { diffCatalogs } from "./diff.ts";

it("reports added, removed, and changed leaves and ignores fingerprints", () => {
	const before = {
		fingerprint: "a",
		routes: [{ method: "GET", path: "/notes" }],
		secrets: ["A"],
	};
	const after = {
		fingerprint: "b",
		routes: [{ method: "POST", path: "/notes" }],
		secrets: ["A", "B"],
	};
	expect(diffCatalogs(before, after)).toEqual([
		{
			kind: "changed",
			path: "routes[0].method",
			before: '"GET"',
			after: '"POST"',
		},
		{ kind: "added", path: "secrets[1]", after: '"B"' },
	]);
	expect(
		diffCatalogs({ b: 1, a: 1 }, { a: 2, b: 2 }).map((c) => c.path),
	).toEqual(["a", "b"]);
	expect(diffCatalogs(after, before)).toContainEqual({
		kind: "removed",
		path: "secrets[1]",
		before: '"B"',
	});
});

it("reads a catalog stored before modules were renamed, so the rename is not a change", () => {
	const old = {
		version: 1,
		application: "shop",
		fingerprint: "a",
		services: [{ name: "shop", endpoints: [], queries: ["ListOrders"] }],
		databases: [{ name: "Shop", service: "shop" }],
		ports: [],
		layout: {
			kind: "monolith",
			runtimes: [{ name: "application", services: ["shop"] }],
		},
	};
	const now = {
		version: 1,
		application: "shop",
		fingerprint: "b",
		modules: [{ name: "shop", endpoints: [], readers: ["ListOrders"] }],
		databases: [{ name: "Shop", module: "shop" }],
		ports: [],
		layout: {
			kind: "monolith",
			runtimes: [{ name: "application", modules: ["shop"] }],
		},
	};
	expect(diffCatalogs(old, now)).toEqual([]);
});
