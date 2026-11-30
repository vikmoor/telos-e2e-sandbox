import { accessProblem } from "telos/platform";
import { describe, expect, it } from "vitest";
import { Freshness } from "../../web/src/freshness.ts";
import { shortRegionName } from "../../web/src/pages/accountRegions.ts";
import {
	answersOf,
	bindRefusal,
	clashes,
	previousOf,
	sayAgain,
	sayBack,
	shows,
	targetRefusal,
	targetWarning,
	withChanges,
} from "../../web/src/pages/canvas/bindings.ts";
import {
	blockerWords,
	fixOf,
	type Issue,
	issueWords,
	placeOf,
	waitWords,
} from "../../web/src/pages/canvas/blockers.ts";
import {
	jobWaitWords,
	newerThanLive,
	progressOf,
	queuedSentence,
	stageOfPhase,
	waitingWords,
	withActivity,
} from "../../web/src/pages/canvas/deployWords.ts";
import {
	type Card,
	canvasGraph,
	changeOf,
	type Instances,
	namesByRuntime,
	type Part,
	waitOf,
} from "../../web/src/pages/canvas/graph.ts";
import {
	arrange,
	autoLayout,
	CARD,
	COLUMN,
	freeSlot,
	keptPlaces,
	nearestFree,
	type Positions,
	ROW,
	readingOrder,
	rowsFor,
	twinOf,
} from "../../web/src/pages/canvas/layout.ts";
import {
	crosses,
	curveOf,
	laned,
	placeLabels,
	pointAt,
	rounded,
	routeAround,
	routeCorners,
	spreads,
} from "../../web/src/pages/canvas/lines.ts";
import {
	cardChange,
	pendingItems,
	settingChanges,
} from "../../web/src/pages/canvas/pending.ts";
import {
	runsOnRequest,
	sayResult,
	valuesOf,
} from "../../web/src/pages/canvas/runsOn.ts";
import {
	canvasKey,
	readCanvas,
	writeCanvas,
} from "../../web/src/pages/canvas/saved.ts";
import {
	historyMove,
	openedHere,
	openedState,
	selectionOf,
	takeAdd,
	withAdd,
	withSelection,
} from "../../web/src/pages/canvas/selection.ts";
import {
	DEPTH,
	dropped,
	EMPTY_HISTORY,
	forgotten,
	laterTouching,
	pushed,
	redone,
	spent,
	undone,
} from "../../web/src/pages/canvas/undo.ts";
import {
	anyVisible,
	baseView,
	firstView,
	fitAll,
	freeArea,
	inside,
	intersects,
	onScreen,
	panToShow,
	READABLE_ZOOM,
	restorable,
	sameView,
} from "../../web/src/pages/canvas/viewport.ts";
import {
	problemSummary,
	removedByHand,
} from "../../web/src/pages/previewProblems.ts";
import { defaultName } from "../../web/src/pages/resources/defaultName.ts";
import { sameReading } from "../../web/src/reading.ts";

type Resource = Instances["resources"][number];
type Binding = Instances["bindings"][number];

const part = (
	kind: Part["kind"],
	name: string,
	overrides: Partial<Part> = {},
): Part =>
	({
		kind,
		name,
		known: true,
		editable: true,
		binding: null,
		deployed: { provider: "aws", url: null },
		target: { provider: "aws", source: "environment" },
		inherited: { provider: "aws" },
		...overrides,
	}) as never;

const resource = (name: string, overrides: Partial<Resource> = {}): Resource =>
	({
		kind: "database",
		name,
		status: "ready",
		provider: "neon",
		region: "aws-us-east-2",
		connection: "",
		details: {},
		boundAs: [],
		inUse: false,
		deployedAccess: null,
		job: null,
		next: null,
		retry: { create: false, remove: false },
		...overrides,
	}) as never;

const binding = (
	declared: string,
	bound: string,
	state: Binding["state"] = "bound",
): Binding => ({
	declared,
	resource: bound,
	explicit: declared !== bound,
	state,
	sharedFrom: null,
	problem: null,
	deployed: null,
});

const catalog = {
	modules: [
		{ name: "orders", databases: ["Shop"] },
		{ name: "reports", databases: ["Analytics"] },
	],
	layout: {
		runtimes: [
			{ name: "api", modules: ["orders"] },
			{ name: "jobs", modules: ["reports"] },
		],
	},
};

describe("the canvas graph", () => {
	it("draws a line from each runtime to the database answering the names its modules declare", () => {
		const { cards, links } = canvasGraph({
			inventory: {
				services: [
					part("runtime", "api"),
					part("runtime", "jobs"),
					part("webApp", "site"),
				],
			},
			instances: {
				resources: [resource("Shop"), resource("Warehouse")],
				bindings: [binding("Shop", "Shop"), binding("Analytics", "Warehouse")],
			},
			catalog,
		});
		// Web apps lead; databases follow the services.
		expect(cards.map((card) => card.id)).toEqual([
			"webApp:site",
			"runtime:api",
			"runtime:jobs",
			"database:Shop",
			"database:Warehouse",
		]);
		expect(links).toEqual([
			{
				id: "runtime:api->Shop",
				source: "runtime:api",
				target: "database:Shop",
				declared: "Shop",
				explicit: false,
			},
			{
				id: "runtime:jobs->Analytics",
				source: "runtime:jobs",
				target: "database:Warehouse",
				declared: "Analytics",
				explicit: true,
			},
		]);
	});

	it("shows a declared name nothing here answers as a card of its own, joined to its runtime", () => {
		const { cards, links } = canvasGraph({
			inventory: { services: [part("runtime", "application")] },
			instances: {
				resources: [],
				bindings: [binding("Shop", "Shop", "missing")],
			},
			catalog: null,
		});
		expect(cards.map((card) => card.id)).toEqual([
			"runtime:application",
			"name:Shop",
		]);
		expect(links.map((link) => link.target)).toEqual(["name:Shop"]);
	});

	it("takes every runtime to use a name when the catalog does not say which", () => {
		expect(
			Object.fromEntries(namesByRuntime(["a", "b"], ["Shop"], null)),
		).toEqual({ a: ["Shop"], b: ["Shop"] });
		expect(
			Object.fromEntries(
				namesByRuntime(["api", "jobs"], ["Shop", "Analytics"], catalog),
			),
		).toEqual({ api: ["Shop"], jobs: ["Analytics"] });
	});

	it("says what waits on a database's next deploy only once something is deployed", () => {
		const bound: Card = {
			kind: "database",
			id: "database:Shop",
			resource: resource("Shop", { boundAs: ["Shop"], inUse: false }),
		};
		expect(changeOf(bound, false)).toBeNull();
		expect(changeOf(bound, true)?.badge).toBe("New");
		const unbound: Card = {
			kind: "database",
			id: "database:Old",
			resource: resource("Old", { boundAs: [], inUse: true }),
		};
		// Round 7: only its use ends, so not "Leaving" (which reads as being deleted).
		expect(changeOf(unbound, true)?.badge).toBe("Unbound");
		const steady: Card = {
			kind: "database",
			id: "database:Shop",
			resource: resource("Shop", { boundAs: ["Shop"], inUse: true }),
		};
		expect(changeOf(steady, true)).toBeNull();
	});
});

describe("what waits on the next deploy", () => {
	const target = (overrides: Record<string, unknown> = {}) =>
		({
			provider: "aws",
			region: "us-east-1",
			connection: "",
			customCredentials: false,
			memoryMb: null,
			timeoutSeconds: null,
			source: "environment",
			...overrides,
		}) as never;
	const service = (p: Part): Card => ({
		kind: "service",
		id: `${p.kind}:${p.name}`,
		part: p,
	});
	const runtimes = new Map([
		["api", ["Shop"]],
		["jobs", ["Analytics"]],
	]);

	it("lists a saved runs-on change in words, marks the card Edited, and offers to put it back", () => {
		const worker = part("runtime", "jobs", {
			target: target({ memoryMb: 2048, source: "own" }),
			deployedTarget: target(),
		} as never);
		const items = pendingItems({
			cards: [service(worker)],
			bindings: [],
			runtimeNames: runtimes,
			deployed: true,
		});
		expect(items).toEqual([
			expect.objectContaining({
				card: "runtime:jobs",
				title: "jobs",
				badge: "Edited",
				says: "memory 512 → 2048 MB",
				revert: { kind: "runs-on", part: worker, to: worker.deployedTarget },
			}),
		]);
		expect(cardChange(items)).toEqual({
			badge: "Edited",
			says: "memory 512 → 2048 MB",
		});
		// Before the first deploy, nothing is pending: everything is new.
		expect(
			pendingItems({
				cards: [service(worker)],
				bindings: [],
				runtimeNames: runtimes,
				deployed: false,
			}),
		).toEqual([]);
	});

	it("says each setting that differs, and a move of provider when what ran is not on record", () => {
		expect(
			settingChanges(
				"runtime",
				target({ region: "us-east-2", timeoutSeconds: 60 }),
				target(),
			),
		).toEqual(["region us-east-1 → us-east-2", "timeout 30 → 60 s"]);
		expect(
			settingChanges("runtime", target({ provider: "local" }), target()),
		).toEqual(["moves to Local process"]);
		const moved = part("runtime", "api", {
			target: target({ provider: "local", source: "own" }),
			deployedTarget: null,
		} as never);
		expect(
			pendingItems({
				cards: [service(moved)],
				bindings: [],
				runtimeNames: runtimes,
				deployed: true,
			}),
		).toEqual([
			expect.objectContaining({
				badge: "Edited",
				says: "moves to Local process",
				revert: null,
			}),
		]);
		const same = part("runtime", "api", {
			target: target(),
			deployedTarget: target(),
		} as never);
		expect(
			pendingItems({
				cards: [service(same)],
				bindings: [],
				runtimeNames: runtimes,
				deployed: true,
			}),
		).toEqual([]);
	});

	it("lists a name moved to another database once, on the runtimes using it, with a way back", () => {
		const moved = { ...binding("Analytics", "Archive"), deployed: "Analytics" };
		const archive: Card = {
			kind: "database",
			id: "database:Archive",
			resource: resource("Archive", { boundAs: ["Analytics"], inUse: false }),
		};
		const analytics: Card = {
			kind: "database",
			id: "database:Analytics",
			resource: resource("Analytics", { boundAs: [], inUse: true }),
		};
		const items = pendingItems({
			cards: [archive, analytics],
			bindings: [moved],
			runtimeNames: runtimes,
			deployed: true,
		});
		expect(items).toEqual([
			{
				key: "runtime:jobs:Analytics",
				card: "runtime:jobs",
				title: "jobs",
				badge: "Edited",
				says: "Analytics: Analytics → Archive",
				revert: { kind: "binding", changes: { Analytics: "Analytics" } },
			},
		]);
		// A database whose access changes on deploy is listed on its own, with nothing to revert.
		const replaced: Card = {
			kind: "database",
			id: "database:Shop",
			resource: resource("Shop", {
				boundAs: ["Shop"],
				inUse: true,
				deployedAccess: "earlier",
			}),
		};
		expect(
			pendingItems({
				cards: [replaced],
				bindings: [],
				runtimeNames: runtimes,
				deployed: true,
			}),
		).toEqual([
			expect.objectContaining({
				card: "database:Shop",
				badge: "Edited",
				revert: null,
			}),
		]);
	});

	it("badges a card with the strongest of its changes and says all of them", () => {
		expect(
			cardChange([
				{
					key: "a",
					card: "c",
					title: "c",
					badge: "Edited",
					says: "memory 512 → 1024 MB",
					revert: null,
				},
				{
					key: "b",
					card: "c",
					title: "c",
					badge: "New",
					says: "Deployed for the first time",
					revert: null,
				},
			]),
		).toEqual({
			badge: "New",
			says: "memory 512 → 1024 MB; Deployed for the first time",
		});
		expect(cardChange([])).toBeNull();
	});
});

describe("the canvas's history", () => {
	const entry = (id: number, label = "move") => ({
		id,
		label,
		undo: () => true,
		redo: () => true,
	});

	it("undoes moves and binds in order, and a new change ends what could be done again", () => {
		let history = pushed(
			pushed(EMPTY_HISTORY, entry(1)),
			entry(2, "bind jobs → Archive"),
		);
		expect(history.past.at(-1)?.label).toBe("bind jobs → Archive");
		const bind = history.past.at(-1);
		if (!bind) throw new Error("no entry");
		history = undone(history, bind);
		expect(history.past.map((e) => e.id)).toEqual([1]);
		expect(history.future.map((e) => e.id)).toEqual([2]);
		const again = history.future[0];
		if (!again) throw new Error("no entry");
		expect(redone(history, again).past.map((e) => e.id)).toEqual([1, 2]);
		history = pushed(history, entry(3));
		expect(history.future).toEqual([]);
	});

	it("drops an entry undone out of turn from its toast, and keeps only the newest", () => {
		const history = pushed(pushed(EMPTY_HISTORY, entry(1, "bind")), entry(2));
		const bind = history.past[0];
		if (!bind) throw new Error("no entry");
		expect(dropped({ ...history, future: [entry(9)] }, bind)).toEqual({
			past: [history.past[1]],
			future: [],
		});
		let long = EMPTY_HISTORY;
		for (let i = 0; i < DEPTH + 5; i++) long = pushed(long, entry(i));
		expect(long.past).toHaveLength(DEPTH);
		expect(long.past[0]?.id).toBe(5);
	});
});

describe("lines and their labels", () => {
	const ends = (id: string, sy: number, ty: number) => ({
		id,
		source: { x: 0, y: sy },
		target: { x: 300, y: ty },
		sourceSide: "right" as const,
		targetSide: "left" as const,
	});
	const size = { w: 60, h: 20 };

	it("draws a curve from end to end, leaning apart where lines share a card", () => {
		const curve = curveOf(ends("a", 0, 100));
		expect(pointAt(curve, 0)).toEqual({ x: 0, y: 0 });
		expect(pointAt(curve, 1)).toEqual({ x: 300, y: 100 });
		const lean = spreads([
			{
				id: "a",
				source: "api",
				target: "db1",
				toward: { source: 300, target: 0 },
			},
			{
				id: "b",
				source: "api",
				target: "db2",
				toward: { source: 0, target: 0 },
			},
		]);
		// The line to the higher card leans up, the other down; each reaches its card alone.
		expect(lean.get("b")).toEqual({ source: -7, target: 0 });
		expect(lean.get("a")).toEqual({ source: 7, target: 0 });
		const leaned = curveOf({
			...ends("b", 0, 0),
			spread: { source: -7, target: 0 },
		});
		expect(leaned[1]?.y).toBe(-7);
	});

	it("never sets a label where two lines cross, and keeps two labels apart", () => {
		// Two lines crossing in the middle: each label sits away from the crossing, on its own line.
		const lines = [
			{ id: "a", curve: curveOf(ends("a", 0, 200)), size },
			{ id: "b", curve: curveOf(ends("b", 200, 0)), size },
		];
		const placed = placeLabels(lines);
		for (const line of lines) {
			const at = placed.get(line.id);
			if (!at) throw new Error("no label");
			expect(Math.hypot(at.x - 150, at.y - 100)).toBeGreaterThan(40);
			// On its own line: some point of its curve is where the label is.
			const on = Array.from({ length: 101 }, (_, i) =>
				pointAt(line.curve, i / 100),
			).some((p) => Math.hypot(p.x - at.x, p.y - at.y) < 1);
			expect(on).toBe(true);
		}
		// Two lines on top of each other: the labels do not share a spot.
		const twins = placeLabels([
			{ id: "a", curve: curveOf(ends("a", 0, 100)), size },
			{ id: "b", curve: curveOf(ends("b", 0, 100)), size },
		]);
		const [a, b] = [twins.get("a"), twins.get("b")];
		if (!a || !b) throw new Error("no label");
		expect(Math.abs(a.x - b.x) > size.w || Math.abs(a.y - b.y) > size.h).toBe(
			true,
		);
	});
});

describe("readings made stale by an edit", () => {
	it("counts a reading only when asked for after the last edit ended", () => {
		const freshness = new Freshness();
		const before = freshness.ask();
		expect(freshness.fresh(before)).toBe(true);
		freshness.start();
		// Asked before or during the edit: stale, even if it answers after.
		const during = freshness.ask();
		expect(freshness.fresh(before)).toBe(false);
		expect(freshness.editing).toBe(true);
		freshness.end();
		expect(freshness.fresh(during)).toBe(false);
		const after = freshness.ask();
		expect(freshness.fresh(after)).toBe(true);
		// Two edits at once: nothing counts until both have ended.
		freshness.start();
		freshness.start();
		freshness.end();
		expect(freshness.fresh(freshness.ask())).toBe(false);
		freshness.end();
		expect(freshness.fresh(freshness.ask())).toBe(true);
	});
});

describe("canvas layout", () => {
	const graph = canvasGraph({
		inventory: { services: [part("runtime", "api"), part("runtime", "jobs")] },
		instances: {
			resources: [resource("Analytics"), resource("Spare"), resource("Shop")],
			bindings: [binding("Shop", "Shop"), binding("Analytics", "Analytics")],
		},
		catalog,
	});

	it("puts services in a column and each database level with the runtimes that use it", () => {
		const at = autoLayout(graph.cards, graph.links);
		expect(at["runtime:api"]?.x).toBe(0);
		expect(at["database:Shop"]?.x).toBeGreaterThan(CARD.width);
		// Shop is used by the first runtime, Analytics by the second, Spare by none.
		const order = ["database:Shop", "database:Analytics", "database:Spare"].map(
			(id) => at[id]?.y ?? 0,
		);
		expect(order).toEqual([...order].sort((a, b) => a - b));
	});

	it("fills rows when nothing connects the cards", () => {
		const { cards, links } = canvasGraph({
			inventory: { services: [] },
			instances: {
				resources: ["A", "B", "C", "D"].map((name) => resource(name)),
				bindings: [],
			},
			catalog: null,
		});
		const at = autoLayout(cards, links);
		expect(new Set(Object.values(at).map((p) => p.y)).size).toBe(2);
	});

	it("keeps where cards were left and places a new one where it overlaps none", () => {
		const auto = autoLayout(graph.cards, graph.links);
		const saved = {
			"runtime:api": { x: 0, y: 0 },
			"runtime:jobs": { x: 0, y: 400 },
			// Someone dragged Shop onto where Spare would go.
			"database:Shop": auto["database:Spare"] ?? { x: 0, y: 0 },
			"database:Analytics": { x: 900, y: 0 },
		};
		const placed = arrange(graph.cards, graph.links, saved);
		for (const [id, point] of Object.entries(saved))
			expect(placed[id]).toEqual(point);
		const spare = placed["database:Spare"];
		const others = Object.entries(placed).filter(
			([id]) => id !== "database:Spare",
		);
		for (const [, other] of others)
			expect(
				Math.abs(other.x - (spare?.x ?? 0)) >= CARD.width ||
					Math.abs(other.y - (spare?.y ?? 0)) >= CARD.height,
			).toBe(true);
	});
});

describe("where cards stay", () => {
	const before = canvasGraph({
		inventory: { services: [part("runtime", "api"), part("runtime", "jobs")] },
		instances: {
			resources: [resource("Shop"), resource("Spare")],
			bindings: [
				binding("Shop", "Shop"),
				binding("Analytics", "Analytics", "missing"),
			],
		},
		catalog,
	});

	it("puts a database added for a declared name where that name's dashed card was", () => {
		const placed = arrange(before.cards, before.links, {});
		const dashed = placed["name:Analytics"];
		expect(dashed).toBeDefined();
		const after = canvasGraph({
			inventory: {
				services: [part("runtime", "api"), part("runtime", "jobs")],
			},
			instances: {
				resources: [
					resource("Shop"),
					resource("Spare"),
					resource("Analytics", { status: "pending" }),
				],
				bindings: [
					binding("Shop", "Shop"),
					binding("Analytics", "Analytics", "pending"),
				],
			},
			catalog,
		});
		expect(after.cards.some((card) => card.id === "name:Analytics")).toBe(
			false,
		);
		expect(
			arrange(after.cards, after.links, placed)["database:Analytics"],
		).toEqual(dashed);
		// The other way too: a deleted database's name takes its place.
		expect(twinOf("database:Analytics")).toBe("name:Analytics");
		expect(twinOf("name:Analytics")).toBe("database:Analytics");
		expect(twinOf("runtime:api")).toBeNull();
	});

	it("keeps every card where it was placed whatever the bindings", () => {
		const placed = arrange(before.cards, before.links, {});
		// Spare now answers what Shop did: places are kept, so nothing moves (round 8: the first layout
		// follows the bindings of the moment, so it is no longer the same layout from scratch).
		const rebound = canvasGraph({
			inventory: {
				services: [part("runtime", "api"), part("runtime", "jobs")],
			},
			instances: {
				resources: [resource("Shop"), resource("Spare")],
				bindings: [
					binding("Shop", "Spare"),
					binding("Analytics", "Analytics", "missing"),
				],
			},
			catalog,
		});
		expect(arrange(rebound.cards, rebound.links, placed)).toEqual(placed);
	});

	it("lays a narrow canvas out in one column, the services first, then the databases in the order of their users", () => {
		const at = autoLayout(before.cards, before.links, true);
		expect(new Set(Object.values(at).map((p) => p.x))).toEqual(new Set([0]));
		const order = Object.entries(at)
			.sort(([, a], [, b]) => a.y - b.y)
			.map(([id]) => id);
		expect(order.slice(0, 2).sort()).toEqual(["runtime:api", "runtime:jobs"]);
		// Shop is used by api, which comes first; Analytics by jobs; Spare by nothing.
		expect(order.indexOf("database:Shop")).toBeLessThan(
			order.indexOf("name:Analytics"),
		);
		expect(order.at(-1)).toBe("database:Spare");
	});

	it("moves a card let go on top of another to the nearest spot clear of every card", () => {
		const others = [
			{ x: 0, y: 0 },
			{ x: 0, y: CARD.height + 32 },
		];
		// Clear already: it stays.
		expect(nearestFree({ x: 600, y: 0 }, others)).toEqual({ x: 600, y: 0 });
		// Right on top of the first: the nearest clear spot, close by, covering neither.
		const at = nearestFree({ x: 10, y: 10 }, others);
		for (const other of others)
			expect(
				Math.abs(at.x - other.x) >= CARD.width ||
					Math.abs(at.y - other.y) >= CARD.height,
			).toBe(true);
		expect(Math.hypot(at.x - 10, at.y - 10)).toBeLessThanOrEqual(
			CARD.width + 24,
		);
	});

	it("reads cards left to right along each row, rows top to bottom", () => {
		expect(
			readingOrder({
				b: { x: 400, y: 10 },
				c: { x: 0, y: 200 },
				a: { x: 0, y: 0 },
				d: { x: 400, y: 190 },
			}),
		).toEqual(["a", "b", "c", "d"]);
	});
});

describe("binding a name to a database", () => {
	const answers = answersOf([
		binding("Shop", "Shop"),
		binding("Analytics", "Archive"),
		binding("Audit", "Audit", "missing"),
	]);

	it("refuses what the server refuses: a database answering two declared names", () => {
		// Archive answers Analytics, bound there on purpose.
		const refusal = bindRefusal(answers, "Shop", "Archive");
		expect(refusal?.others).toEqual(["Analytics"]);
		expect(refusal?.reason).toBe(
			"Archive already answers Analytics. A database answers one declared name.",
		);
		// Shop answers Shop by its name, unless Shop is bound elsewhere.
		expect(bindRefusal(answers, "Analytics", "Shop")?.others).toEqual(["Shop"]);
		// Nothing answers Spare's name, so it may answer one.
		expect(bindRefusal(answers, "Shop", "Spare")).toBeNull();
		// Moving a name back to the database of its own name is fine when nothing else is there.
		expect(bindRefusal(answers, "Analytics", "Analytics")).toBeNull();
		expect(clashes({ ...answers, Shop: "Archive" })).toBe(true);
		expect(clashes(answers)).toBe(false);
	});

	it("offers to send the other name home only when it was bound there on purpose and that clashes with nothing", () => {
		expect(bindRefusal(answers, "Shop", "Archive")?.resolution).toEqual({
			Shop: "Archive",
			Analytics: "Analytics",
		});
		// Shop answers Shop by name: there is nowhere to send it.
		expect(bindRefusal(answers, "Analytics", "Shop")?.resolution).toBeNull();
		// Sending Analytics home would clash with a name already bound to Analytics.
		const crowded = { ...answers, Audit: "Analytics" };
		expect(bindRefusal(crowded, "Shop", "Archive")?.resolution).toBeNull();
	});

	it("draws a change at once, with what each database answers, and says what Undo restores", () => {
		const instances = {
			resources: [
				resource("Shop", { boundAs: ["Shop"] }),
				resource("Archive", { boundAs: ["Analytics"] }),
				resource("Analytics", { status: "pending" }),
			],
			bindings: [
				binding("Shop", "Shop"),
				binding("Analytics", "Archive"),
				binding("Audit", "Audit", "missing"),
			],
			base: null,
		} as unknown as Instances;
		const changed = withChanges(instances, { Analytics: "Analytics" });
		expect(
			changed.bindings.find((b) => b.declared === "Analytics"),
		).toMatchObject({
			resource: "Analytics",
			explicit: false,
			state: "pending",
		});
		expect(changed.resources.map((r) => [r.name, r.boundAs])).toEqual([
			["Shop", ["Shop"]],
			["Archive", []],
			["Analytics", ["Analytics"]],
		]);
		expect(
			previousOf(answersOf(instances.bindings), { Analytics: "Analytics" }),
		).toEqual({
			Analytics: "Archive",
		});
		// Nothing to change and nothing to correct: the same object.
		const settled = {
			...instances,
			bindings: instances.bindings.slice(0, 2),
		} as Instances;
		expect(withChanges(settled, {})).toBe(settled);
	});

	it("calls a name answered by a database still waiting to be created pending, not missing", () => {
		const instances = {
			resources: [resource("Analytics", { status: "pending" })],
			bindings: [binding("Analytics", "Analytics", "missing")],
			base: null,
		} as unknown as Instances;
		expect(withChanges(instances, {}).bindings[0]?.state).toBe("pending");
	});
});

describe("saved canvases", () => {
	const memory = () => {
		const items = new Map<string, string>();
		return {
			getItem: (key: string) => items.get(key) ?? null,
			setItem: (key: string, value: string) => void items.set(key, value),
			removeItem: (key: string) => void items.delete(key),
		};
	};

	it("round-trips positions, hidden lines, and the view per project and environment", () => {
		const store = memory();
		const key = canvasKey("shop", "production");
		writeCanvas(store, key, {
			positions: { "database:Shop": { x: 1, y: 2 } },
			hideLinks: true,
			viewport: { x: 10, y: -20, zoom: 0.9 },
		});
		expect(readCanvas(store, key)).toEqual({
			positions: { "database:Shop": { x: 1, y: 2 } },
			hideLinks: true,
			viewport: { x: 10, y: -20, zoom: 0.9 },
		});
		expect(readCanvas(store, canvasKey("shop", "dev")).positions).toEqual({});
		writeCanvas(store, key, null);
		expect(readCanvas(store, key)).toEqual({
			positions: {},
			hideLinks: false,
			viewport: null,
		});
		// A view that is not one (no zoom, or none at all) is no view.
		store.setItem(
			key,
			JSON.stringify({ positions: {}, viewport: { x: 1, y: 2 } }),
		);
		expect(readCanvas(store, key).viewport).toBeNull();
	});

	it("treats unreadable or refused storage as nothing saved", () => {
		const store = memory();
		store.setItem("k", "{not json");
		expect(readCanvas(store, "k").positions).toEqual({});
		store.setItem(
			"k",
			JSON.stringify({ positions: { a: { x: "1" }, b: { x: 1, y: 2 } } }),
		);
		expect(readCanvas(store, "k").positions).toEqual({ b: { x: 1, y: 2 } });
		const refusing = {
			getItem: () => {
				throw new Error("denied");
			},
			setItem: () => {
				throw new Error("denied");
			},
			removeItem: () => undefined,
		};
		expect(readCanvas(refusing, "k").hideLinks).toBe(false);
		expect(() =>
			writeCanvas(refusing, "k", { positions: {}, hideLinks: false }),
		).not.toThrow();
		expect(readCanvas(undefined, "k").positions).toEqual({});
	});
});

describe("the drawer in history", () => {
	it("adds an entry to open a card, reuses it for another, and goes back over it to close", () => {
		expect(historyMove(null, { card: "a" }, null)).toBe("push");
		expect(historyMove({ card: "a" }, { card: "b" }, openedState(null))).toBe(
			"replace",
		);
		expect(
			historyMove({ card: "a" }, { card: "a", view: "x" }, openedState(null)),
		).toBe("replace");
		// Closing what the canvas opened goes back, so Back afterwards does not open it again.
		expect(historyMove({ card: "a" }, null, openedState({ other: 1 }))).toBe(
			"back",
		);
		// Closing what a link opened replaces it.
		expect(historyMove({ card: "a" }, null, null)).toBe("replace");
		expect(openedHere(openedState({ other: 1 }))).toBe(true);
		expect(openedState({ other: 1 })).toMatchObject({ other: 1 });
		expect(openedHere(null)).toBe(false);
	});

	it("takes a request for the Add menu from the address once", () => {
		const asked = withAdd("#/projects/shop/env/production");
		expect(asked).toBe("#/projects/shop/env/production?add=1");
		expect(takeAdd(asked)).toEqual({
			add: true,
			rest: "#/projects/shop/env/production",
		});
		expect(takeAdd("#/p?card=x&add=1")).toEqual({
			add: true,
			rest: "#/p?card=x",
		});
		expect(takeAdd("#/p?card=x").add).toBe(false);
	});
});

describe("the open card in the address", () => {
	it("adds, reads, and removes the card without touching the route", () => {
		const route = "#/projects/shop/env/production";
		const open = withSelection(route, {
			card: "database:Shop",
			view: "bindings",
		});
		expect(open).toBe(`${route}?card=database%3AShop&view=bindings`);
		expect(selectionOf(open)).toEqual({
			card: "database:Shop",
			view: "bindings",
		});
		expect(withSelection(open, null)).toBe(route);
		const deploys = "#/projects/shop/env/production/deploys?attempt=7";
		expect(selectionOf(deploys)).toBeNull();
		expect(withSelection(withSelection(deploys, { card: "x" }), null)).toBe(
			deploys,
		);
	});
});

describe("round four: what waits on the next deploy, said once and put back for real", () => {
	const target = (overrides: Record<string, unknown> = {}) =>
		({
			provider: "aws",
			region: "us-east-1",
			connection: "",
			customCredentials: false,
			memoryMb: null,
			timeoutSeconds: null,
			source: "environment",
			...overrides,
		}) as never;
	const service = (p: Part): Card => ({
		kind: "service",
		id: `${p.kind}:${p.name}`,
		part: p,
	});

	it("puts a default size back as no setting, sent as null rather than left out (Revert of memory)", () => {
		const worker = part("runtime", "jobs", {
			target: target({ memoryMb: 2048, source: "own" }),
			deployedTarget: target({ source: "own" }),
			inherited: target(),
		} as never);
		const request = runsOnRequest(worker, valuesOf(target({ source: "own" })));
		expect(request).toMatchObject({
			provider: "aws",
			memoryMb: null,
			timeoutSeconds: null,
		});
		// Present, not undefined: JSON keeps a null and drops an undefined.
		expect(JSON.parse(JSON.stringify(request))).toHaveProperty(
			"memoryMb",
			null,
		);
		// Inherited, on AWS: the sizing is still the service's own, and still sent.
		expect(runsOnRequest(worker, valuesOf(target()))).toMatchObject({
			provider: "inherit",
			memoryMb: null,
		});
		// A web app has no size.
		expect(
			runsOnRequest(part("webApp", "Shop"), valuesOf(target())),
		).not.toHaveProperty("memoryMb");
	});

	it("says a move of the environment's own region once, on the environment, with nothing to revert per service", () => {
		const moved = (name: string) =>
			part("runtime", name, {
				target: target({ region: "us-east-2" }),
				deployedTarget: target(),
			} as never);
		const items = pendingItems({
			cards: [service(moved("api")), service(moved("jobs"))],
			bindings: [],
			runtimeNames: new Map(),
			deployed: true,
		});
		expect(items).toEqual([
			{
				key: "environment:runs-on",
				card: "environment",
				title: "Environment",
				badge: "Edited",
				says: "region us-east-1 → us-east-2 (api, jobs)",
				revert: null,
			},
		]);
		// Its own size changed too: that is the service's, and can be put back; the region is not said again.
		const sized = part("runtime", "api", {
			target: target({ region: "us-east-2", memoryMb: 1024 }),
			deployedTarget: target(),
		} as never);
		const both = pendingItems({
			cards: [service(sized)],
			bindings: [],
			runtimeNames: new Map(),
			deployed: true,
		});
		expect(
			both.map((item) => [item.card, item.says, item.revert !== null]),
		).toEqual([
			["environment", "region us-east-1 → us-east-2 (api)", false],
			["runtime:api", "memory 512 → 1024 MB", true],
		]);
	});

	it("counts a moved name once however many runtimes use it, and badges each of them", () => {
		const moved = { ...binding("Analytics", "Archive"), deployed: "Analytics" };
		const items = pendingItems({
			cards: [],
			bindings: [moved],
			runtimeNames: new Map([
				["api", ["Analytics"]],
				["jobs", ["Analytics"]],
			]),
			deployed: true,
		});
		expect(items).toEqual([
			{
				key: "runtime:api:Analytics",
				card: "runtime:api",
				also: ["runtime:jobs"],
				title: "api, jobs",
				badge: "Edited",
				says: "Analytics: Analytics → Archive",
				revert: { kind: "binding", changes: { Analytics: "Analytics" } },
			},
		]);
	});

	it("badges a database that answers a name it did not at the live deploy, New or Edited alike", () => {
		const bindings = [
			{ ...binding("Shop", "Archive"), deployed: "Shop" },
			{ ...binding("Analytics", "Shop"), deployed: null },
		];
		const shop: Card = {
			kind: "database",
			id: "database:Shop",
			resource: resource("Shop", { boundAs: ["Analytics"], inUse: true }),
		};
		const archive: Card = {
			kind: "database",
			id: "database:Archive",
			resource: resource("Archive", { boundAs: ["Shop"], inUse: false }),
		};
		expect(changeOf(shop, true, bindings)).toEqual({
			badge: "Edited",
			says: "Answers Analytics from the next deploy",
		});
		expect(changeOf(archive, true, bindings)).toEqual({
			badge: "New",
			says: "Answers Shop from the next deploy",
		});
		// Answering what it answered at the live deploy is no change.
		expect(
			changeOf(shop, true, [{ ...binding("Shop", "Shop"), deployed: "Shop" }]),
		).toBeNull();
	});

	it("ends a saved binding change only on a reading that shows it, not on one asked for before", () => {
		const before = {
			resources: [],
			bindings: [binding("Analytics", "Analytics")],
			base: null,
		} as never;
		const after = {
			resources: [],
			bindings: [binding("Analytics", "Archive")],
			base: null,
		} as never;
		expect(shows(before, { Analytics: "Archive" })).toBe(false);
		expect(shows(after, { Analytics: "Archive" })).toBe(true);
	});
});

describe("round four: readiness in words from what it is about", () => {
	const issue = (overrides: Partial<Issue>): Issue => ({
		kind: "missing",
		message: "",
		subject: "Analytics",
		declared: null,
		waits: false,
		...overrides,
	});

	it("words each kind without reading the server's prose", () => {
		expect(issueWords(issue({ kind: "missing" }))).toBe(
			"No database answers Analytics",
		);
		expect(
			issueWords(
				issue({ kind: "missing", subject: "Archive", declared: "Analytics" }),
			),
		).toBe("Analytics → Archive, which does not exist");
		expect(issueWords(issue({ kind: "creating", waits: true }))).toBe(
			"Analytics is still being created",
		);
		expect(issueWords(issue({ kind: "create-failed" }))).toBe(
			"Analytics could not be created",
		);
		expect(
			issueWords(
				issue({ kind: "deleting", subject: "Archive", declared: "Analytics" }),
			),
		).toBe("Analytics → Archive, which is being deleted");
		expect(
			issueWords(issue({ kind: "delete-failed", subject: "Archive" })),
		).toBe("Archive could not be deleted");
		expect(issueWords(issue({ kind: "secret", subject: "StripeKey" }))).toBe(
			"Secret StripeKey is not set",
		);
	});

	it("blocks on what a deploy would not wait for, and says when one would start otherwise", () => {
		const creating = issue({ kind: "creating", waits: true });
		expect(blockerWords([creating])).toBeNull();
		expect(waitWords([creating])).toBe("Starts when Analytics is ready");
		const secret = issue({ kind: "secret", subject: "StripeKey" });
		expect(blockerWords([creating, secret])).toBe(
			"Secret StripeKey is not set",
		);
		expect(waitWords([creating, secret])).toBeNull();
		expect(
			blockerWords([secret, issue({ kind: "missing", subject: "Shop" })]),
		).toBe("Secret StripeKey is not set (and 1 more)");
	});

	it("round 8: names everything the deploy would wait for by the worker's rule, not only what readiness is about", () => {
		const creating = issue({ kind: "creating", waits: true });
		const held = (
			name: string,
			stage = "production",
			action = "create" as const,
		) => ({
			name,
			action,
			stage,
		});
		// Orders, an unrelated database being added meanwhile, holds the deploy too.
		expect(
			waitWords([creating], [held("Analytics"), held("Orders")], "production"),
		).toBe("Starts when Analytics and Orders are ready");
		// Nothing readiness is about, still something to wait for.
		expect(waitWords([], [held("Orders")], "production")).toBe(
			"Starts when Orders is ready",
		);
		expect(
			waitWords(
				[],
				[held("A"), held("B"), held("C"), held("Ledger", "staging")],
				"production",
			),
		).toBe("Starts when A, B and 2 more are ready");
		// Round 9: another environment's database said plainly, as where it is.
		expect(waitWords([], [held("Ledger", "staging")], "production")).toBe(
			"Starts when Ledger in staging is ready",
		);
		expect(
			waitWords(
				[],
				[{ name: "Old", action: "destroy", stage: "production" }],
				"production",
			),
		).toBe("Starts when work on Old ends");
		expect(waitWords([], [], "production")).toBeNull();
		const secret = issue({ kind: "secret", subject: "StripeKey" });
		expect(waitWords([secret], [held("Orders")], "production")).toBeNull();
	});

	it("leads to the way to fix the first blocker: its card, Add, or the page", () => {
		const cards = new Set(["database:Archive", "name:Orders"]);
		expect(fixOf([issue({ kind: "missing" })], cards)).toEqual({
			kind: "add",
			name: "Analytics",
			label: "Add Analytics",
		});
		expect(
			fixOf(
				[
					issue({
						kind: "deleting",
						subject: "Archive",
						declared: "Analytics",
					}),
				],
				cards,
			),
		).toEqual({
			kind: "card",
			card: "database:Archive",
			label: "Open Archive",
		});
		expect(
			fixOf([issue({ kind: "secret", subject: "StripeKey" })], cards),
		).toMatchObject({ kind: "page", tab: "secrets" });
		expect(fixOf([issue({ kind: "creating", waits: true })], cards)).toBeNull();
	});
});

describe("round four: a preview's problems in short words", () => {
	// The server's own sentences (pulls/removal.ts, platform/receipts.ts, platform/previews.ts).
	it("pins the wording it reads", () => {
		const byHand =
			"Preview demo of production is not removed automatically (on its pull request's closing or expiry): no deploy of it is on record, and its receipt does not prove the settings it was deployed with. To remove it, use Remove preview; that removal runs with production's settings, from abc.";
		expect(removedByHand(byHand)).toBe(true);
		expect(problemSummary(byHand)).toBe(
			"It is not removed when it expires or its pull request closes. Remove it below when you are done with it.",
		);
		const drift = (access: "earlier" | "uncertain" | "unknown") =>
			accessProblem("demo", {
				database: "Shop",
				resource: "Shop",
				instance: {
					kind: "database",
					name: "Shop",
					owner: { kind: "environment", name: "production" },
				},
				access,
			});
		expect(problemSummary(drift("unknown"))).toBe(
			"The Shop database its deploy used is gone. Deploy it again.",
		);
		expect(problemSummary(drift("uncertain"))).toBe(
			"What it reaches for Shop cannot be confirmed until it is deployed again.",
		);
		expect(problemSummary(drift("earlier"))).toBe(
			"Shop changed since it was deployed. Deploy it again to use the new one.",
		);
		expect(
			problemSummary(
				"Preview demo is recorded as a preview of production, but database Shop belongs to dev. It is blocked for repair: it cannot deploy until it is removed, and removing it is allowed.",
			),
		).toBe(
			"Its records disagree, so it cannot be deployed. Remove it to start again.",
		);
	});
});

describe("round five: which databases may take a new name", () => {
	const job = (
		action: string,
		status: string,
		extra: Record<string, unknown> = {},
	) => ({
		id: "j",
		action,
		status,
		createdAt: "2026-11-20T00:00:00.000Z",
		...extra,
	});
	// Every state an instance can be in, beside what the server's bindings check (`putBindings`) does with it.
	const states: readonly [string, Partial<Resource>, "accepted" | RegExp][] = [
		["ready", {}, "accepted"],
		[
			"waiting to be created",
			{ status: "pending", job: job("create", "queued") } as never,
			"accepted",
		],
		[
			"being created",
			{ status: "pending", job: job("create", "running") } as never,
			"accepted",
		],
		[
			"provisioning with its record",
			{ status: "provisioning", job: job("create", "running") } as never,
			"accepted",
		],
		[
			"whose create failed",
			{
				status: "failed",
				during: "provision",
				job: job("create", "failed"),
			} as never,
			"accepted",
		],
		[
			"being deleted (its record)",
			{ status: "destroying" } as never,
			/is being deleted/,
		],
		[
			"waiting to be deleted",
			{ job: job("destroy", "queued") } as never,
			/is being deleted/,
		],
		[
			"being deleted (its job)",
			{ job: job("destroy", "running") } as never,
			/is being deleted/,
		],
		[
			"being removed (external)",
			{ provider: "external", job: job("forget", "queued") } as never,
			/is being deleted/,
		],
		[
			"to be deleted once created",
			{
				status: "pending",
				job: job("create", "running"),
				next: job("destroy", "queued"),
			} as never,
			/is being deleted/,
		],
		[
			"whose delete failed (its record)",
			{ status: "failed", during: "destroy" } as never,
			/Deleting .* failed/,
		],
		[
			// Its record still ready: the delete failed before changing anything (a deploy uses it).
			"whose delete failed before changing anything",
			{ job: job("destroy", "failed", { error: "x" }) } as never,
			"accepted",
		],
		[
			"whose removal failed (external)",
			{ provider: "external", job: job("forget", "failed") } as never,
			"accepted",
		],
		[
			"whose delete was cancelled before it began",
			{ job: job("destroy", "failed", { didNothing: true }) } as never,
			"accepted",
		],
		[
			"never added (external)",
			{
				provider: "external",
				status: "failed",
				job: job("adopt", "failed"),
			} as never,
			/never added/,
		],
		[
			"whose URL change failed",
			{ provider: "external", job: job("replace", "failed") } as never,
			"accepted",
		],
	];
	// Of those it takes, the ones no deploy can use yet are offered with a warning (round six).
	const warned = new Set(["whose create failed"]);
	for (const [said, overrides, expected] of states)
		it(`a database ${said}: ${expected === "accepted" ? (warned.has(said) ? "takes it, with a warning" : "takes it") : "is refused, saying why"}`, () => {
			const target = resource("Archive", overrides);
			const refusal = targetRefusal(target);
			if (expected === "accepted") expect(refusal).toBeNull();
			else {
				expect(refusal?.reason).toMatch(expected);
				expect(refusal?.short.length).toBeGreaterThan(0);
			}
			const warning = targetWarning(target);
			if (warned.has(said))
				expect(warning?.reason).toMatch(
					/Could not be created: binding to it blocks the next deploy/,
				);
			else expect(warning).toBeNull();
		});
});

describe("round five: taking back a binding nothing deployed had", () => {
	it("offers to send the name back to its own database, and not when that would clash", () => {
		const runtimes = new Map([["jobs", ["Analytics"]]]);
		// jobs is new: nothing deployed answers Analytics yet, and it was bound to Archive here.
		const fresh = { ...binding("Analytics", "Archive"), deployed: null };
		const archive: Card = {
			kind: "database",
			id: "database:Archive",
			resource: resource("Archive", { boundAs: ["Analytics"], inUse: false }),
		};
		const [item] = pendingItems({
			cards: [archive],
			bindings: [fresh],
			runtimeNames: runtimes,
			deployed: true,
		});
		expect(item).toMatchObject({
			card: "database:Archive",
			revert: { kind: "binding", changes: { Analytics: "Analytics" } },
			reverts: "Analytics goes back to its own database",
		});
		// Its own database already answers another name: going back would clash, so nothing is offered.
		const clash = { ...binding("Shop", "Analytics"), deployed: "Analytics" };
		const [refused] = pendingItems({
			cards: [archive],
			bindings: [fresh, clash],
			runtimeNames: runtimes,
			deployed: true,
		}).filter((i) => i.card === "database:Archive");
		expect(refused?.revert ?? null).toBeNull();
	});
});

describe("round five: a deploy's progress in words", () => {
	it("says what a queued deploy waits for, from what the server said", () => {
		expect(
			waitingWords(
				{
					kind: "resource",
					name: "Analytics",
					action: "create",
					stage: "production",
				},
				"production",
			),
		).toBe("waiting for Analytics to finish creating");
		expect(
			waitingWords(
				{ kind: "resource", name: "Shop", action: "destroy", stage: "staging" },
				"production",
			),
		).toBe("waiting for Shop in staging to finish being deleted");
		expect(
			waitingWords(
				{ kind: "deploy", target: "pr-5", status: "running" },
				"production",
			),
		).toBe("waiting for another deploy of this project (pr-5)");
		expect(waitingWords({ kind: "worker" }, "production")).toBe(
			"waiting for a worker",
		);
		expect(waitingWords(undefined, "production")).toBeNull();
	});

	it("shows a deploy's stage, never a removal's, and a failure only when newer than what is live", () => {
		const attempt = (status: string, extra: Record<string, unknown> = {}) =>
			({
				id: "a1",
				action: "deploy",
				status,
				createdAt: "2026-11-20T00:00:00.000Z",
				...extra,
			}) as never;
		const of = (
			latest: never,
			phase: string | null = null,
			deployedAt?: string,
		) =>
			progressOf({
				project: "shop",
				environment: "production",
				latest,
				deployedAt,
				phase,
			});
		expect(
			of(attempt("queued", { waitingFor: { kind: "worker" } })),
		).toMatchObject({
			stage: "queued",
			label: "Queued",
			detail: "waiting for a worker",
		});
		expect(of(attempt("running"), "Running tests")).toMatchObject({
			stage: "building",
			label: "Building…",
		});
		expect(of(attempt("running"), "Deploying resources")).toMatchObject({
			stage: "deploying",
			label: "Deploying…",
		});
		expect(
			of(attempt("failed"), null, "2026-11-19T00:00:00.000Z"),
		).toMatchObject({ stage: "failed", tone: "bad" });
		expect(of(attempt("failed"), null, "2026-11-21T00:00:00.000Z")).toBeNull();
		expect(of(attempt("succeeded"))).toBeNull();
		expect(of(attempt("running", { action: "destroy" }))).toBeNull();
		expect(stageOfPhase("Queued")).toBe("queued");
		expect(stageOfPhase("Recording result")).toBe("deploying");
		expect(stageOfPhase("Preparing build")).toBe("building");
	});
});

describe("round six: adding a database is a step of the history", () => {
	const entry = (id: number, label: string, touches?: string[]) => ({
		id,
		label,
		undo: () => true,
		redo: () => true,
		...(touches ? { touches } : {}),
	});

	it("takes a spent step off the history without undoing anything older, and keeps what could be redone", () => {
		const bind = entry(1, "bind worker → orders", ["orders", "Analytics"]);
		const add = entry(2, "add Temp", ["Temp"]);
		const history = { past: [bind, add], future: [entry(9, "move")] };
		// Undo on the add once Temp is created: it goes; the bind below it is untouched.
		expect(spent(history, add)).toEqual({
			past: [bind],
			future: history.future,
		});
		// Undone in turn instead, it can be done again.
		expect(undone(history, add).future[0]?.id).toBe(2);
	});

	it("undoes the binds made to a database added before the add itself, newest first", () => {
		const add = entry(1, "add Temp", ["Temp"]);
		const move = entry(2, "move");
		const bind = entry(3, "bind worker → Temp", ["Temp", "Analytics"]);
		const other = entry(4, "bind api → Shop", ["Shop"]);
		const again = entry(5, "bind worker → Temp", ["Analytics", "Temp"]);
		const history = pushed(
			pushed(pushed(pushed(pushed(EMPTY_HISTORY, add), move), bind), other),
			again,
		);
		expect(laterTouching(history, add).map((e) => e.id)).toEqual([5, 3]);
		// A step involving no database, or the newest, has nothing after it to undo first.
		expect(laterTouching(history, move)).toEqual([]);
		expect(laterTouching(history, again)).toEqual([]);
	});

	it("drops every step involving a deleted database, done or undone, rather than failing later", () => {
		const add = entry(1, "add Temp", ["Temp"]);
		const bind = entry(2, "bind worker → Temp", ["Temp", "Analytics"]);
		const move = entry(3, "move");
		const later = entry(4, "bind api → Temp", ["Temp", "Shop"]);
		const history = { past: [add, bind, move], future: [later] };
		expect(forgotten(history, "Temp")).toEqual({ past: [move], future: [] });
		expect(forgotten(history, "Nothing")).toEqual(history);
	});

	it("offers a name for a new database: the first declared name nothing answers, else a neutral one free here", () => {
		expect(defaultName(["Analytics", "Reports"], ["Analytics"])).toBe(
			"Reports",
		);
		expect(defaultName([], ["Shop"])).toBe("Postgres");
		expect(defaultName(["Shop"], ["Shop", "Postgres", "Postgres2"])).toBe(
			"Postgres3",
		);
	});
});

describe("round six: why a database's job waits", () => {
	const where = {
		project: "shop",
		environment: "production",
		name: "Temp",
		action: "deleted",
	};

	it("names the deploy, the job ahead of it on the database, or the worker, with the way to it", () => {
		expect(
			jobWaitWords(
				{ kind: "deploy", target: "pr-5", status: "running" },
				where,
			),
		).toMatchObject({
			short: "deploy of pr-5 is running",
			link: { href: "#/projects/shop/pulls/5" },
		});
		expect(
			jobWaitWords(
				{ kind: "deploy", target: "staging", status: "queued" },
				where,
			),
		).toMatchObject({
			short: "deploy of staging starts first",
			link: { href: "#/projects/shop/env/staging/deploys" },
		});
		expect(
			jobWaitWords(
				{
					kind: "resource",
					name: "Temp",
					action: "create",
					stage: "production",
				},
				where,
			),
		).toMatchObject({ short: "waits for its create", link: null });
		expect(jobWaitWords({ kind: "worker" }, where)?.short).toBe(
			"for the worker",
		);
		expect(jobWaitWords(undefined, where)).toBeNull();
	});

	it("is said only for a job that is queued", () => {
		const waiting = {
			kind: "deploy",
			target: "pr-5",
			status: "running",
		} as const;
		const queued = resource("Temp", {
			status: "pending",
			job: {
				id: "j",
				action: "create",
				status: "queued",
				createdAt: "",
				waitingFor: waiting,
			},
		} as never);
		expect(waitOf(queued, where)?.long).toMatch(
			/A deploy of pr-5 is running.*Temp starts once that deploy ends/,
		);
		const running = resource("Temp", {
			status: "pending",
			job: { id: "j", action: "create", status: "running", createdAt: "" },
		} as never);
		expect(waitOf(running, where)).toBeNull();
	});
});

describe("round six: words", () => {
	it("says an undo, a redo and a bind's way back by what they leave, never backwards", () => {
		const application = part("runtime", "application", {
			target: { provider: "aws", source: "environment", memoryMb: 1024 },
			inherited: { provider: "aws" },
		} as never);
		const values = (memoryMb: number) =>
			({
				provider: "inherit",
				connection: "",
				region: "",
				memoryMb,
				timeoutSeconds: null,
			}) as const;
		// Undoing 1024 → 512 leaves 1024.
		expect(sayResult(application, values(512), values(1024), "back")).toBe(
			"memory back to 1024 MB",
		);
		expect(sayResult(application, values(1024), values(512), "again")).toBe(
			"memory to 512 MB again",
		);
		expect(sayBack({ Analytics: "Analytics" })).toBe(
			"Analytics back on its own database",
		);
		expect(sayBack({ Analytics: "Archive" })).toBe("Analytics back on Archive");
		expect(sayAgain({ Analytics: "Archive" })).toBe(
			"Analytics on Archive again",
		);
	});

	it("shortens a region to its place for a card", () => {
		expect(shortRegionName("aws-us-east-1")).toBe("N. Virginia");
		expect(shortRegionName("us-east-2")).toBe("Ohio");
		expect(shortRegionName("mars-1")).toBe("mars-1");
	});

	it("lines a nudged card up with the column and row it lands in", () => {
		const others = [
			{ x: 0, y: 0 },
			{ x: 0, y: CARD.height + 32 },
		];
		// Let go 9 px out of the column, on top of the first card.
		const at = nearestFree({ x: 9, y: 20 }, others);
		expect(at.x).toBe(0);
		expect([-1, 2].map((k) => k * (CARD.height + 32))).toContain(at.y);
	});
});

describe("round seven: one viewport policy", () => {
	// A 1440×757 window's canvas, with the summary and Add above, the controls on the left, the bar below.
	const canvas = { width: 1391, height: 623 };
	const overlays = [
		{
			side: "top" as const,
			rect: { left: 14, top: 14, right: 202, bottom: 106 },
		},
		{
			side: "top" as const,
			rect: { left: 1258, top: 14, right: 1378, bottom: 45 },
		},
		{
			side: "left" as const,
			rect: { left: 14, top: 400, right: 47, bottom: 609 },
		},
		{
			side: "bottom" as const,
			rect: { left: 570, top: 568, right: 821, bottom: 609 },
		},
	];
	const free = freeArea(canvas, overlays);
	const card = (x: number, y: number) => ({
		left: x,
		top: y,
		right: x + 264,
		bottom: y + 112,
	});

	it("leaves out a band along each edge as deep as what floats over it reaches, and a gap", () => {
		expect(free).toEqual({ left: 67, top: 126, right: 1371, bottom: 548 });
		for (const { rect } of overlays) expect(intersects(rect, free)).toBe(false);
		// A drawer takes the right.
		const drawer = freeArea(canvas, [
			...overlays,
			{ side: "right", rect: { left: 823, top: 12, right: 1379, bottom: 611 } },
		]);
		expect(drawer.right).toBe(803);
	});

	it("first paints everything when it can be read, and otherwise reads from the top left", () => {
		const few = { left: 0, top: 0, right: 680, bottom: 440 };
		const view = firstView(few, free);
		expect(view.zoom).toBeGreaterThanOrEqual(READABLE_ZOOM);
		expect(view.zoom).toBeLessThanOrEqual(1);
		expect(inside(onScreen(view, few), free)).toBe(true);
		const many = { left: 0, top: 0, right: 3000, bottom: 2000 };
		const big = firstView(many, free);
		expect(big.zoom).toBe(READABLE_ZOOM);
		expect(onScreen(big, many).left).toBeCloseTo(free.left);
		expect(onScreen(big, many).top).toBeCloseTo(free.top);
		// A phone's column: fitted to the width, read from its top.
		const column = { left: 0, top: 0, right: 336, bottom: 2000 };
		const phone = firstView(
			column,
			{ left: 20, top: 90, right: 370, bottom: 760 },
			{ narrow: true },
		);
		expect(phone.zoom).toBe(1);
		expect(onScreen(phone, column).top).toBeCloseTo(90);
	});

	it("fits every card on Fit, below a readable zoom if need be, clear of every overlay", () => {
		const many = { left: 0, top: 0, right: 3000, bottom: 2000 };
		const view = fitAll(many, free, 0.2);
		expect(view.zoom).toBeLessThan(READABLE_ZOOM);
		const shown = onScreen(view, many);
		expect(inside(shown, free)).toBe(true);
		for (const { rect } of overlays)
			expect(intersects(rect, shown)).toBe(false);
		// Never above a card's own size.
		expect(
			fitAll({ left: 0, top: 0, right: 100, bottom: 100 }, free, 0.2).zoom,
		).toBe(1);
	});

	it("pans by the least amount that shows a card whole, and never zooms", () => {
		const view = { x: 0, y: 0, zoom: 0.85 };
		// Already whole: the very same view.
		expect(panToShow(view, card(300, 300), free)).toBe(view);
		// Off to the right, beside a drawer: only x moves, just enough.
		const beside = { ...free, right: 803 };
		const moved = panToShow(view, card(900, 300), beside);
		expect(moved.zoom).toBe(0.85);
		expect(moved.y).toBe(0);
		expect(onScreen(moved, card(900, 300)).right).toBeCloseTo(803);
		// Under the summary: down, just enough.
		const up = panToShow(view, card(20, 20), free);
		expect(onScreen(up, card(20, 20)).top).toBeCloseTo(free.top);
		expect(onScreen(up, card(20, 20)).left).toBeCloseTo(free.left);
	});

	it("puts a saved view back only when a card would show in it", () => {
		const cards = [card(0, 0), card(408, 0)];
		expect(
			restorable({ x: 100, y: 150, zoom: 1 }, cards, free, {
				min: 0.2,
				max: 2,
			}),
		).toBe(true);
		expect(
			restorable({ x: -5000, y: 150, zoom: 1 }, cards, free, {
				min: 0.2,
				max: 2,
			}),
		).toBe(false);
		expect(
			restorable({ x: 0, y: 0, zoom: 9 }, cards, free, { min: 0.2, max: 2 }),
		).toBe(false);
		expect(restorable(null, cards, free, { min: 0.2, max: 2 })).toBe(false);
		expect(anyVisible({ x: 0, y: 0, zoom: 1 }, [], free)).toBe(false);
		expect(sameView({ x: 1, y: 2, zoom: 1 }, { x: 1.2, y: 2.1, zoom: 1 })).toBe(
			true,
		);
		expect(sameView({ x: 1, y: 2, zoom: 1 }, { x: 3, y: 2, zoom: 1 })).toBe(
			false,
		);
	});
});

describe("round seven: a binding to a database that could not be created", () => {
	it("is a change like any other, with the warning, and can be put back", () => {
		const graph = canvasGraph({
			inventory: {
				services: [part("runtime", "api"), part("runtime", "jobs")],
			},
			instances: {
				resources: [
					resource("Shop", { inUse: true, boundAs: ["Shop"] }),
					resource("Analytics"),
					resource("Broken", {
						status: "failed",
						boundAs: ["Analytics"],
						job: {
							id: "j",
							action: "create",
							status: "failed",
							error: "quota",
						},
					} as never),
				],
				bindings: [
					binding("Shop", "Shop"),
					{ ...binding("Analytics", "Broken"), deployed: null },
				],
			},
			catalog,
		});
		const items = pendingItems({
			cards: graph.cards,
			bindings: [
				binding("Shop", "Shop"),
				{ ...binding("Analytics", "Broken"), deployed: null },
			],
			runtimeNames: new Map([
				["api", ["Shop"]],
				["jobs", ["Analytics"]],
			]),
			deployed: true,
		});
		const broken = items.find((item) => item.card === "database:Broken");
		expect(broken?.warning).toBe(true);
		expect(broken?.says).toMatch(/could not be created/);
		expect(broken?.revert).toEqual({
			kind: "binding",
			changes: { Analytics: "Analytics" },
		});
		// One answering only its own name waits on being fixed, not on a deploy: nothing listed.
		const own = canvasGraph({
			inventory: { services: [part("runtime", "jobs")] },
			instances: {
				resources: [
					resource("Analytics", {
						status: "failed",
						boundAs: ["Analytics"],
						job: {
							id: "j",
							action: "create",
							status: "failed",
							error: "quota",
						},
					} as never),
				],
				bindings: [{ ...binding("Analytics", "Analytics"), deployed: null }],
			},
			catalog,
		});
		const card = own.cards.find((c) => c.id === "database:Analytics");
		expect(
			card &&
				changeOf(card, true, [
					{ ...binding("Analytics", "Analytics"), deployed: null },
				]),
		).toBeNull();
	});
});

describe("round seven: a layout that suits the room", () => {
	const many = canvasGraph({
		inventory: {
			services: [
				part("webApp", "Shop"),
				part("runtime", "api"),
				part("runtime", "jobs"),
			],
		},
		instances: {
			resources: ["Shop", "Analytics", "A", "B", "C", "D", "E", "F", "G"].map(
				(name) => resource(name),
			),
			bindings: [binding("Shop", "Shop"), binding("Analytics", "Analytics")],
		},
		catalog,
	});

	it("chooses rows per column from the number of cards alone, about 16:10, between 3 and 8", () => {
		// Round 8: no longer from the window's height, so a first layout is the same on every screen.
		expect(rowsFor(1)).toBe(3);
		expect(rowsFor(6)).toBe(3);
		expect(rowsFor(10)).toBe(4);
		expect(rowsFor(17)).toBe(5);
		expect(rowsFor(200)).toBe(8);
		for (const n of [4, 9, 17, 30]) {
			const rows = rowsFor(n);
			const columns = Math.ceil(n / rows);
			const shape =
				((columns - 1) * COLUMN + CARD.width) /
				((rows - 1) * ROW + CARD.height);
			expect(shape).toBeGreaterThan(0.9);
			expect(shape).toBeLessThan(2.6);
		}
	});

	it("wraps databases into columns of that many rows, each near the runtime using it", () => {
		const at = autoLayout(many.cards, many.links, false, 3);
		const ys = Object.values(at).map((p) => p.y);
		expect(Math.max(...ys)).toBe(2 * ROW);
		// Shop is used by api (row 1), Analytics by jobs (row 2): level with them, in the first database column.
		expect(at["database:Shop"]).toEqual({ x: COLUMN, y: ROW });
		expect(at["database:Analytics"]).toEqual({ x: COLUMN, y: 2 * ROW });
		// No two cards share a slot.
		const slots = Object.values(at).map((p) => `${p.x},${p.y}`);
		expect(new Set(slots).size).toBe(slots.length);
		// Taller rooms, fewer columns.
		const columns = (rows: number) =>
			new Set(
				Object.values(autoLayout(many.cards, many.links, false, rows)).map(
					(p) => p.x,
				),
			).size;
		expect(columns(3)).toBeGreaterThan(columns(8));
		// The same for the same cards.
		expect(autoLayout(many.cards, many.links, false, 3)).toEqual(at);
	});

	it("puts a new card in a free slot and frees the slot of one that goes", () => {
		const placed = arrange(many.cards, many.links, {});
		// Everything placed where A would go, by hand under the old rule (pins): A goes to a free slot.
		const saved = { "database:B": placed["database:A"] ?? { x: 0, y: 0 } };
		const again = arrange(many.cards, many.links, saved, false, { pins: true });
		const a = again["database:A"];
		expect(a).toBeDefined();
		for (const [id, p] of Object.entries(again))
			if (id !== "database:A")
				expect(
					Math.abs(p.x - (a?.x ?? 0)) >= CARD.width ||
						Math.abs(p.y - (a?.y ?? 0)) >= CARD.height,
				).toBe(true);
		// Round 8: a card deleted leaves the rest where they were; its slot is free for the next.
		const fewer = canvasGraph({
			inventory: {
				services: [
					part("webApp", "Shop"),
					part("runtime", "api"),
					part("runtime", "jobs"),
				],
			},
			instances: {
				resources: ["Shop", "Analytics", "B", "C", "D", "E", "F", "G", "H"].map(
					(name) => resource(name),
				),
				bindings: [binding("Shop", "Shop"), binding("Analytics", "Analytics")],
			},
			catalog,
		});
		const next = arrange(fewer.cards, fewer.links, placed);
		for (const card of fewer.cards)
			if (card.id !== "database:H")
				expect(next[card.id]).toEqual(placed[card.id]);
		expect(next["database:H"]).toEqual(placed["database:A"]);
	});

	it("snaps a card let go on another to a free slot of that card's grid", () => {
		const others = [
			{ x: 0, y: 0 },
			{ x: 0, y: ROW },
			{ x: COLUMN, y: 0 },
		];
		// Let go 10 px beside the first: into its column, a row away, not a few pixels out of line.
		const at = nearestFree({ x: 10, y: 6 }, others);
		expect(Math.abs(at.x % COLUMN)).toBe(0);
		expect(Math.abs(at.y % ROW)).toBe(0);
		expect(others.some((o) => o.x === at.x && o.y === at.y)).toBe(false);
	});

	it("routes a line round cards in its way, along the corridors, and keeps its label off every card", () => {
		const box = (x: number, y: number) => ({
			left: x,
			top: y,
			right: x + 264,
			bottom: y + 112,
		});
		// worker (column 0, row 2) to a database two columns over (row 0): column 1 is in the way.
		const ends = {
			id: "w",
			source: { x: 264, y: 2 * ROW + 56 },
			target: { x: 2 * COLUMN, y: 56 },
			sourceSide: "right" as const,
			targetSide: "left" as const,
		};
		const inTheWay = [box(COLUMN, 0), box(COLUMN, ROW), box(COLUMN, 2 * ROW)];
		expect(crosses(curveOf(ends), inTheWay)).toBe(true);
		const routed = routeAround(ends, inTheWay);
		expect(crosses(routed, inTheWay)).toBe(false);
		expect(pointAt(routed, 0)).toEqual(ends.source);
		expect(pointAt(routed, 1)).toEqual(ends.target);
		// Nothing in the way: one turn, down the corridor before the card it reaches (round 9: every
		// line is right-angled, none a curve).
		expect(routeCorners(ends, [box(COLUMN, 3 * ROW)])).toHaveLength(4);
		// Its label lands in a corridor, on no card (ends included).
		const cards = [...inTheWay, box(0, 2 * ROW), box(2 * COLUMN, 0)];
		const size = { w: 70, h: 22 };
		const label = placeLabels([{ id: "w", curve: routed, size }], cards).get(
			"w",
		);
		expect(label).toBeDefined();
		for (const c of cards)
			expect(
				intersects(
					{
						left: (label?.x ?? 0) - size.w / 2,
						right: (label?.x ?? 0) + size.w / 2,
						top: (label?.y ?? 0) - size.h / 2,
						bottom: (label?.y ?? 0) + size.h / 2,
					},
					c,
				),
			).toBe(false);
	});
});

describe("round eight: a card's place is given once and then kept", () => {
	const services = [
		part("webApp", "Shop"),
		part("runtime", "api"),
		part("runtime", "jobs"),
	];
	const graphOf = (
		names: readonly string[],
		bindings = [binding("Shop", "Shop"), binding("Analytics", "Analytics")],
	) =>
		canvasGraph({
			inventory: { services },
			instances: { resources: names.map((name) => resource(name)), bindings },
			catalog,
		});
	const memory = () => {
		const items = new Map<string, string>();
		return {
			getItem: (key: string) => items.get(key) ?? null,
			setItem: (key: string, value: string) => void items.set(key, value),
			removeItem: (key: string) => void items.delete(key),
		};
	};
	const same = (a: Positions, b: Positions, ids: readonly string[]) => {
		for (const id of ids) expect(a[id], id).toEqual(b[id]);
	};
	/** A visit: the places saved, laid out and kept, as the canvas saves them. */
	const visit = (
		graph: ReturnType<typeof graphOf>,
		saved: Positions,
		narrow = false,
	) => keptPlaces(saved, arrange(graph.cards, graph.links, saved, narrow));

	it("lays a canvas seen for the first time out once, and keeps every place across adds, removes, binds and reloads", () => {
		const start = graphOf(["Shop", "Analytics", "Archive"]);
		const first = visit(start, {});
		expect(first).toEqual(autoLayout(start.cards, start.links));
		const ids = start.cards.map((card) => card.id);
		// Three databases added (here, another tab, the CLI): the others stay put, on the next visit too.
		const more = graphOf([
			"Shop",
			"Analytics",
			"Archive",
			"Ledger",
			"Events",
			"Billing",
		]);
		const second = visit(more, first);
		same(second, first, ids);
		const reloaded = visit(more, second);
		expect(reloaded).toEqual(second);
		// No two cards share a place.
		const spots = Object.values(second).map((p) => `${p.x},${p.y}`);
		expect(new Set(spots).size).toBe(spots.length);
		// A binding changed: nothing moves.
		const rebound = graphOf(
			["Shop", "Analytics", "Archive", "Ledger", "Events", "Billing"],
			[binding("Shop", "Ledger"), binding("Analytics", "Archive")],
		);
		expect(visit(rebound, reloaded)).toEqual(reloaded);
		// One removed: the rest stay, and its slot is free for the next one.
		const fewer = graphOf([
			"Shop",
			"Analytics",
			"Archive",
			"Ledger",
			"Billing",
		]);
		const third = visit(fewer, reloaded);
		same(
			third,
			reloaded,
			fewer.cards.map((card) => card.id),
		);
		const fourth = visit(
			graphOf(["Shop", "Analytics", "Archive", "Ledger", "Billing", "Queue"]),
			third,
		);
		expect(fourth["database:Queue"]).toEqual(reloaded["database:Events"]);
		// The one removed comes back while its place is free: it gets it back.
		expect(visit(more, third)["database:Events"]).toEqual(
			reloaded["database:Events"],
		);
	});

	it("depends on nothing about the window: the same cards get the same first layout", () => {
		const graph = graphOf(["Shop", "Analytics", ..."ABCDEFGHIJKL".split("")]);
		expect(arrange(graph.cards, graph.links, {})).toEqual(
			arrange(graph.cards, graph.links, {}),
		);
		expect(rowsFor(graph.cards.length)).toBe(5);
		const ys = Object.values(autoLayout(graph.cards, graph.links)).map(
			(p) => p.y,
		);
		expect(Math.max(...ys)).toBe(4 * ROW);
	});

	it("puts a new database a runtime uses beside it, and one nothing uses in the first free slot of the database columns", () => {
		const graph = graphOf(["Shop", "Archive"]);
		const placed = visit(graph, {});
		// jobs (row 2) declares Analytics: a database added for it goes level with jobs, one column over.
		const added = graphOf(["Shop", "Archive", "Analytics"]);
		const jobs = placed["runtime:jobs"] ?? { x: 0, y: 0 };
		const analytics = arrange(added.cards, added.links, placed)[
			"database:Analytics"
		];
		expect(analytics?.y).toBe(jobs.y);
		expect(analytics?.x).toBe(jobs.x + COLUMN);
		// Its place taken already: the nearest row in that column, before a column further.
		const crowded = {
			...placed,
			"database:Elsewhere": { x: jobs.x + COLUMN, y: jobs.y },
		};
		const kinds = new Map(added.cards.map((card) => [card.id, card.kind]));
		const card = added.cards.find((c) => c.id === "database:Analytics");
		if (!card) throw new Error("no Analytics");
		const spot = freeSlot(card, added.links, crowded, kinds);
		expect(spot.x).toBe(jobs.x + COLUMN);
		expect(Math.abs(spot.y - jobs.y)).toBe(ROW);
		// Nothing uses Spare: the first free slot of the database columns.
		const spare = graphOf(["Shop", "Archive", "Spare"]);
		const at = arrange(spare.cards, spare.links, placed)["database:Spare"];
		const databases = Object.entries(placed)
			.filter(([id]) => id.startsWith("database:") || id.startsWith("name:"))
			.map(([, p]) => p);
		// The first database column is full (Archive, Shop, the dashed Analytics): the next one's top.
		expect(databases.filter((p) => p.x === COLUMN)).toHaveLength(3);
		expect(at).toEqual({ x: 2 * COLUMN, y: 0 });
	});

	it("lays a used database out beside its runtime before one nothing uses", () => {
		// Postgres answers Analytics (jobs, row 2); A to F answer nothing.
		const graph = graphOf(
			["Shop", "Postgres", "A", "B", "C", "D", "E", "F"],
			[binding("Shop", "Shop"), binding("Analytics", "Postgres")],
		);
		const at = autoLayout(graph.cards, graph.links);
		expect(at["database:Postgres"]).toEqual({
			x: COLUMN,
			y: at["runtime:jobs"]?.y,
		});
		expect(at["database:Shop"]).toEqual({ x: COLUMN, y: at["runtime:api"]?.y });
	});

	it("keeps a wide and a narrow layout in stores of their own, and lays out an old store's pins once", () => {
		const store = memory();
		const wide = canvasKey("shop", "production");
		const narrow = canvasKey("shop", "production", true);
		expect(wide).not.toBe(narrow);
		writeCanvas(store, wide, {
			positions: { "runtime:api": { x: 0, y: 0 } },
			hideLinks: false,
		});
		expect(readCanvas(store, narrow).positions).toEqual({});
		// Version 2 kept only places chosen by hand: they are read as pins, the view is not put back.
		store.setItem(
			"telos.canvas.v2:shop:staging",
			JSON.stringify({
				positions: { "database:Shop": { x: 900, y: 600 } },
				hideLinks: true,
				viewport: { x: 1, y: 2, zoom: 1 },
			}),
		);
		const legacy = readCanvas(store, canvasKey("shop", "staging"));
		expect(legacy).toEqual({
			positions: { "database:Shop": { x: 900, y: 600 } },
			hideLinks: true,
			viewport: null,
			pins: true,
		});
		const graph = graphOf(["Shop", "Analytics"]);
		const placed = arrange(graph.cards, graph.links, legacy.positions, false, {
			pins: true,
		});
		expect(placed["database:Shop"]).toEqual({ x: 900, y: 600 });
		const auto = autoLayout(graph.cards, graph.links);
		expect(placed["runtime:api"]).toEqual(auto["runtime:api"]);
		expect(placed["database:Analytics"]).toEqual(auto["database:Analytics"]);
		// A narrow visit's layout is its own: the wide one's places are not used there.
		const column = visit(graph, {}, true);
		expect(new Set(Object.values(column).map((p) => p.x))).toEqual(
			new Set([0]),
		);
	});
});

describe("round eight: lines in lanes, labels in view", () => {
	const box = (x: number, y: number) => ({
		left: x,
		top: y,
		right: x + 264,
		bottom: y + 112,
	});
	// Two runtimes (rows 1 and 2) to databases two columns over: both go round column 1.
	const inTheWay = [box(COLUMN, 0), box(COLUMN, ROW), box(COLUMN, 2 * ROW)];
	const line = (id: string, from: number, to: number) => ({
		id,
		source: { x: 264, y: from * ROW + 56 },
		target: { x: 2 * COLUMN, y: to * ROW + 56 },
		sourceSide: "right" as const,
		targetSide: "left" as const,
	});

	it("gives lines sharing a corridor a lane each, a few pixels apart, ends unmoved", () => {
		const a = line("a", 1, 0);
		const b = line("b", 2, 0);
		const routes = new Map([
			["a", routeCorners(a, inTheWay) ?? []],
			["b", routeCorners(b, inTheWay) ?? []],
		]);
		const [ra, rb] = [routes.get("a") ?? [], routes.get("b") ?? []];
		expect(ra.length).toBe(6);
		// Unlaned, both run down the same x out of the first column.
		expect(ra[1]?.x).toBe(rb[1]?.x);
		const out = laned(routes);
		const [la, lb] = [out.get("a") ?? [], out.get("b") ?? []];
		expect(Math.abs((la[1]?.x ?? 0) - (lb[1]?.x ?? 0))).toBeGreaterThanOrEqual(
			6,
		);
		expect(la[1]?.x).toBe(la[2]?.x);
		expect(lb[1]?.x).toBe(lb[2]?.x);
		// And along the gap between the rows they share.
		expect(ra[2]?.y).toBe(rb[2]?.y);
		expect(Math.abs((la[2]?.y ?? 0) - (lb[2]?.y ?? 0))).toBeGreaterThanOrEqual(
			6,
		);
		// Their ends stay where the cards are.
		expect(la[0]).toEqual(a.source);
		expect(la.at(-1)).toEqual(a.target);
		expect(lb[0]).toEqual(b.source);
		expect(lb.at(-1)).toEqual(b.target);
		// A line alone keeps its corridor's middle.
		expect(laned(new Map([["a", ra]])).get("a")).toEqual(ra);
	});

	it("turns a label towards the end that shows, never cut by the canvas's edge", () => {
		const ends = {
			id: "w",
			source: { x: 264, y: 56 },
			target: { x: 1200, y: 56 },
			sourceSide: "right" as const,
			targetSide: "left" as const,
		};
		const curve = curveOf(ends);
		const size = { w: 70, h: 22 };
		const free = placeLabels([{ id: "w", curve, size }]).get("w");
		// Unseen, it sits towards the database, past 700.
		expect(free?.x ?? 0).toBeGreaterThan(700);
		// The view ends at 600: the label moves into it, whole.
		const visible = { left: -100, top: -100, right: 600, bottom: 500 };
		const shown = placeLabels([{ id: "w", curve, size }], [], visible).get("w");
		expect((shown?.x ?? 0) + size.w / 2).toBeLessThanOrEqual(600);
	});
});

describe("round nine: a canvas kept current, logs in place, one kind of line", () => {
	it("keeps a reading that says the same, and tells a different one apart", () => {
		const a = {
			resources: [{ name: "Orders", status: "ready" }],
			bindings: [],
		};
		expect(sameReading(a, JSON.parse(JSON.stringify(a)))).toBe(true);
		expect(
			sameReading(a, {
				resources: [{ name: "Orders", status: "deleting" }],
				bindings: [],
			}),
		).toBe(false);
		expect(sameReading(a, a)).toBe(true);
	});

	it("names everything a queued deploy waits for, as the header does, and says truthfully what will not stay", () => {
		const held = (name: string, stage = "production", extra = {}) => ({
			name,
			action: "create" as const,
			stage,
			...extra,
		});
		// The header's words and a queued deploy's corner are one formatter's.
		const both = [held("Orders"), held("Analytics")];
		expect(waitWords([], both, "production")).toBe(
			"Starts when Orders and Analytics are ready",
		);
		const queued = progressOf({
			project: "shop",
			environment: "production",
			latest: {
				id: "d1",
				action: "deploy",
				status: "queued",
				createdAt: "2026-11-20T00:00:00.000Z",
				waitingFor: {
					kind: "resource",
					name: "Orders",
					action: "create",
					stage: "production",
				},
			},
			deployedAt: undefined,
			phase: null,
			held: both,
			link: "#/projects/shop/env/production?card=environment&view=deploy",
		});
		expect(queued?.detail).toBe("Starts when Orders and Analytics are ready");
		// Its progress and log are in the environment's drawer, not on another page.
		expect(queued?.href).toBe(
			"#/projects/shop/env/production?card=environment&view=deploy",
		);
		// Another environment's databases, grouped and said as where they are.
		expect(
			waitWords(
				[],
				[held("Analytics", "staging"), held("Here", "staging")],
				"production",
			),
		).toBe("Starts when Analytics and Here in staging are ready");
		expect(
			waitWords(
				[],
				[held("Orders"), held("Analytics", "staging")],
				"production",
			),
		).toBe("Starts when Orders and Analytics in staging are ready");
		// Said as one list, never "A and B and C in dev", even when a name here is also one there.
		expect(
			waitWords(
				[],
				[held("Analytics"), held("Ledger"), held("Analytics", "dev")],
				"production",
			),
		).toBe("Starts when Analytics, Ledger and Analytics in dev are ready");
		expect(
			waitWords(
				[],
				[held("Orders"), held("Ledger", "dev"), held("Here", "staging")],
				"production",
			),
		).toBe("Starts when Orders, Ledger in dev and Here in staging are ready");
		// A database deleted once created is not waited for as ready: its work ends.
		expect(
			waitWords(
				[],
				[held("Temp", "production", { removed: true })],
				"production",
			),
		).toBe("Starts when work on Temp ends");
		expect(
			waitWords(
				[],
				[held("Orders"), held("Temp", "production", { removed: true })],
				"production",
			),
		).toBe("Starts when Orders is ready and work on Temp ends");
	});

	it("routes every line the one way, right-angled, so none is a curve beside another's corridor", () => {
		const box = (x: number, y: number) => ({
			left: x,
			top: y,
			right: x + 264,
			bottom: y + 112,
		});
		const ends = (id: string, sy: number, ty: number, tx = COLUMN) => ({
			id,
			source: { x: 264, y: sy },
			target: { x: tx, y: ty },
			sourceSide: "right" as const,
			targetSide: "left" as const,
		});
		const straight = (corners: readonly { x: number; y: number }[]) =>
			corners
				.slice(1)
				.every(
					(p, i) =>
						Math.abs(p.x - (corners[i]?.x ?? 0)) < 0.5 ||
						Math.abs(p.y - (corners[i]?.y ?? 0)) < 0.5,
				);
		// Nothing in the way, a row apart: one turn, every stretch level or upright.
		const one = routeCorners(ends("a", 56, ROW + 56), []);
		expect(one).toHaveLength(4);
		expect(straight(one)).toBe(true);
		// Level: straight across.
		expect(routeCorners(ends("b", 56, 56), [])).toHaveLength(2);
		// Round a card in the way, still right-angled.
		const round = routeCorners(ends("c", 2 * ROW + 56, 56, 2 * COLUMN), [
			box(COLUMN, 0),
			box(COLUMN, ROW),
			box(COLUMN, 2 * ROW),
		]);
		expect(straight(round)).toBe(true);
		// A card behind its runtime: out, along a gap, and in, right-angled.
		const behind = routeCorners(ends("d", 56, ROW + 56, 0), []);
		expect(straight(behind)).toBe(true);
		// Two lines from one runtime leave it apart: no stretch of one lies on the other.
		const spread = (id: string, by: number, ty: number) => ({
			...ends(id, 56, ty, 2 * COLUMN),
			spread: { source: by, target: 0 },
		});
		const up = routeCorners(spread("u", -7, 56), []);
		const down = routeCorners(spread("v", 7, ROW + 56), []);
		expect(up[0]?.y).not.toBe(down[0]?.y);
		// A phone's column: both on the right, out beside the cards, laned apart where they share it.
		const phone = (id: string, sy: number, ty: number) => ({
			id,
			source: { x: 300, y: sy },
			target: { x: 300, y: ty },
			sourceSide: "right" as const,
			targetSide: "right" as const,
		});
		const routes = new Map([
			["p", routeCorners(phone("p", 50, 400), [])],
			["q", routeCorners(phone("q", 200, 500), [])],
		]);
		expect(straight(routes.get("p") ?? [])).toBe(true);
		const lanes = laned(routes);
		expect(
			Math.abs((lanes.get("p")?.[1]?.x ?? 0) - (lanes.get("q")?.[1]?.x ?? 0)),
		).toBeGreaterThanOrEqual(6);
	});

	it("puts a card arriving in a free slot inside the layout before growing it", () => {
		const card = (name: string) =>
			({ id: `database:${name}`, kind: "database" }) as never;
		// Three database columns of two rows, with a hole at the top of the last: an arrival takes it.
		const placed: Positions = {
			"database:A": { x: COLUMN, y: 0 },
			"database:B": { x: COLUMN, y: ROW },
			"database:C": { x: 2 * COLUMN, y: 0 },
			"database:D": { x: 2 * COLUMN, y: ROW },
			"database:E": { x: 3 * COLUMN, y: ROW },
		};
		const kinds = new Map(
			Object.keys(placed).map((id) => [id, "database" as const]),
		);
		expect(freeSlot(card("New"), [], placed, kinds)).toEqual({
			x: 3 * COLUMN,
			y: 0,
		});
	});
});

describe("round ten: one reading of a deploy, the view kept the person's own", () => {
	it("takes away only the automatic pan a drawer made: one, or several, or none", () => {
		const before = { x: 100, y: 50, zoom: 0.9 };
		const once = { x: -360, y: 50, zoom: 0.9 };
		expect(baseView(once, { before, after: once })).toEqual(before);
		// Card A, then B: the session runs from the view before A to after B.
		const twice = { x: -420, y: -80, zoom: 0.9 };
		expect(baseView(twice, { before, after: twice })).toEqual(before);
		// No automatic pan outstanding (none made, or the person moved the view by hand): the view is theirs.
		const theirs = { x: 12, y: -30, zoom: 1.1 };
		expect(baseView(theirs, null)).toEqual(theirs);
		// The view now differs from where the pan left it (a pan limit stopped it short): only the delta goes.
		expect(
			baseView({ x: -300, y: 50, zoom: 0.9 }, { before, after: once }),
		).toEqual({
			x: 160,
			y: 50,
			zoom: 0.9,
		});
	});

	it("shows a failed deploy newer than what is live by the list's order, not by a timestamp it may share", () => {
		const T = "2026-11-19T12:00:00.000Z";
		const live = {
			id: "a",
			action: "deploy",
			status: "succeeded",
			createdAt: T,
			receipt: { deployedAt: "2026-11-19T12:00:01.000Z" },
		};
		const failed = {
			id: "b",
			action: "deploy",
			status: "failed",
			createdAt: T,
		};
		// Listed newest first: the failure came after the live release's own attempt.
		expect(
			newerThanLive([failed, live], failed, "2026-11-19T12:00:01.000Z"),
		).toBe(true);
		// Listed after it: older.
		expect(
			newerThanLive([live, failed], failed, "2026-11-19T12:00:01.000Z"),
		).toBe(false);
		// The live release's attempt not listed: by time, as before.
		expect(newerThanLive([failed], failed, "2026-11-19T12:00:01.000Z")).toBe(
			false,
		);
		expect(newerThanLive([failed], failed, "2026-11-19T11:00:00.000Z")).toBe(
			true,
		);
		expect(newerThanLive([failed], failed, undefined)).toBe(true);
		const progress = progressOf({
			project: "shop",
			environment: "production",
			latest: failed,
			deployedAt: "2026-11-19T12:00:01.000Z",
			phase: null,
			deploys: [failed, live],
		});
		expect(progress?.stage).toBe("failed");
	});

	it("takes a deploy's status from its activity when that has got further, never back", () => {
		const listed = {
			deploys: [
				{ id: "a", kind: "run", status: "queued" },
				{ id: "z", kind: "run", status: "succeeded" },
			],
		} as never;
		const running = withActivity(listed, "a", {
			status: "running",
		} as never) as unknown as {
			deploys: { id: string; status: string }[];
		};
		expect(running.deploys.map((d) => d.status)).toEqual([
			"running",
			"succeeded",
		]);
		const stale = withActivity(
			{ deploys: [{ id: "a", kind: "run", status: "running" }] } as never,
			"a",
			{ status: "queued" } as never,
		) as unknown as { deploys: { status: string }[] };
		expect(stale.deploys[0]?.status).toBe("running");
	});

	it("says a queued deploy in one sentence, whatever words say why", () => {
		expect(queuedSentence("waiting for Analytics to finish creating")).toBe(
			"Queued, waiting for Analytics to finish creating.",
		);
		expect(queuedSentence("Starts when Analytics is ready")).toBe(
			"Queued, starts when Analytics is ready.",
		);
		expect(queuedSentence(null)).toBe("Queued.");
	});

	it("leads from what blocks Deploy to its card, for each kind", () => {
		const issue = (
			kind: Issue["kind"],
			subject: string,
			declared: string | null = null,
		) => ({ kind, subject, declared, message: "", waits: false }) as Issue;
		const cards = new Set(["name:Analytics", "database:Orders", "name:Shop"]);
		expect(placeOf([issue("missing", "Analytics")], cards)).toEqual({
			kind: "card",
			card: "name:Analytics",
			label: "Open Analytics",
		});
		// No dashed card for it: Add.
		expect(placeOf([issue("missing", "Ledger")], cards)?.kind).toBe("add");
		expect(placeOf([issue("create-failed", "Orders")], cards)).toMatchObject({
			kind: "card",
			card: "database:Orders",
		});
		expect(placeOf([issue("secret", "StripeKey")], cards)).toMatchObject({
			kind: "page",
			tab: "secrets",
		});
		expect(placeOf([issue("configuration", "")], cards)?.kind).toBe(
			"readiness",
		);
		expect(placeOf([], cards)).toBeNull();
	});

	it("puts the first view, when not everything fits, where the card that blocks Deploy shows", () => {
		const content = { left: 0, top: 0, right: 1400, bottom: 1500 };
		const free = { left: 80, top: 160, right: 1060, bottom: 640 };
		const plain = firstView(content, free);
		const focus = { left: 408, top: 1200, right: 672, bottom: 1330 };
		const shown = firstView(content, free, { focus });
		expect(plain.zoom).toBe(shown.zoom);
		expect(inside(onScreen(shown, focus), free)).toBe(true);
		// Already in view at top left: nothing moves.
		const near = { left: 0, top: 0, right: 264, bottom: 130 };
		expect(firstView(content, free, { focus: near })).toEqual(plain);
	});

	it("keeps a label off what floats over the canvas, as it keeps off cards", () => {
		const curve = rounded([
			{ x: 0, y: 0 },
			{ x: 400, y: 0 },
		]);
		const size = { w: 60, h: 22 };
		const free = placeLabels([{ id: "l", curve, size }]).get("l");
		expect(free).toBeDefined();
		const over = {
			left: (free?.x ?? 0) - 40,
			top: -30,
			right: (free?.x ?? 0) + 40,
			bottom: 30,
		};
		const moved = placeLabels([{ id: "l", curve, size }], [over]).get("l");
		expect(Math.abs((moved?.x ?? 0) - (free?.x ?? 0))).toBeGreaterThan(40);
	});
});
