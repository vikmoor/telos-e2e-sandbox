/**
 * The geometry of the canvas's lines: each a right-angled path with rounded
 * corners from a runtime's handle to the card answering one of its names
 * (one style and one routing for every line), leaving and reaching a card
 * apart where several share it, along the corridors between columns and
 * rows, round the cards in its way, each in a lane of its own where
 * corridors are shared (so two lines share no pixels but where they cross,
 * at a right angle), and a label for each set along its own line, clear of
 * the other lines, the other labels, and every card. Pure, so it is tested
 * apart from the canvas.
 */

export type Side = "left" | "right" | "top" | "bottom";
export type Point = { readonly x: number; readonly y: number };

/** One line's ends, as the canvas draws it. */
export type Ends = {
	readonly id: string;
	readonly source: Point;
	readonly target: Point;
	readonly sourceSide: Side;
	readonly targetSide: Side;
	/** How far its curve leans from its neighbours' at each end, across the direction it leaves in. */
	readonly spread?: { readonly source: number; readonly target: number };
};

/** One or more cubic segments end to end: a start, then three points per segment. */
export type Curve = readonly Point[];

/** A card's box on the canvas, which a line goes round and a label keeps off. */
export type Box = {
	readonly left: number;
	readonly top: number;
	readonly right: number;
	readonly bottom: number;
};

/** How far a control point stands off its end, as React Flow's bezier lines do. */
const offset = (distance: number) =>
	distance >= 0 ? 0.5 * distance : 0.35 * 25 * Math.sqrt(-distance);

function control(
	side: Side,
	from: Point,
	to: Point,
	spread: number,
	same: boolean,
): Point {
	// Both ends on one side (a phone's column): the line curves out beside the cards, never across them.
	if (same) {
		const bulge = Math.max(
			24,
			40 + Math.abs(to.y - from.y) * 0.12 + spread * 2,
		);
		if (side === "right")
			return { x: Math.max(from.x, to.x) + bulge, y: from.y };
		if (side === "left")
			return { x: Math.min(from.x, to.x) - bulge, y: from.y };
	}
	switch (side) {
		case "left":
			return { x: from.x - offset(from.x - to.x), y: from.y + spread };
		case "right":
			return { x: from.x + offset(to.x - from.x), y: from.y + spread };
		case "top":
			return { x: from.x + spread, y: from.y - offset(from.y - to.y) };
		case "bottom":
			return { x: from.x + spread, y: from.y + offset(to.y - from.y) };
	}
}

export function curveOf(ends: Ends): Curve {
	const spread = ends.spread ?? { source: 0, target: 0 };
	const same = ends.sourceSide === ends.targetSide;
	return [
		ends.source,
		control(ends.sourceSide, ends.source, ends.target, spread.source, same),
		control(ends.targetSide, ends.target, ends.source, spread.target, same),
		ends.target,
	];
}

/** The point a share `t` (0 to 1) of the way along, each segment taking an equal share. */
export function pointAt(curve: Curve, t: number): Point {
	const segments = Math.max(1, Math.floor((curve.length - 1) / 3));
	const at = Math.min(segments - 1, Math.floor(Math.max(0, t) * segments));
	return pointOn(curve, at, Math.min(1, Math.max(0, t) * segments - at));
}

function pointOn(curve: Curve, segment: number, t: number): Point {
	const [a, b, c, d] = [0, 1, 2, 3].map(
		(k) => curve[segment * 3 + k] ?? curve.at(-1) ?? { x: 0, y: 0 },
	) as [Point, Point, Point, Point];
	const u = 1 - t;
	const w = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t] as const;
	return {
		x: w[0] * a.x + w[1] * b.x + w[2] * c.x + w[3] * d.x,
		y: w[0] * a.y + w[1] * b.y + w[2] * c.y + w[3] * d.y,
	};
}

export const pathOf = (curve: Curve) => {
	const [start, ...rest] = curve;
	let path = `M${start?.x ?? 0},${start?.y ?? 0}`;
	for (let i = 0; i + 2 < rest.length; i += 3) {
		const [b, c, d] = [rest[i], rest[i + 1], rest[i + 2]] as [
			Point,
			Point,
			Point,
		];
		path += ` C${b.x},${b.y} ${c.x},${c.y} ${d.x},${d.y}`;
	}
	return path;
};

const within = (p: Point, box: Box, margin: number) =>
	p.x > box.left - margin &&
	p.x < box.right + margin &&
	p.y > box.top - margin &&
	p.y < box.bottom + margin;

/** Whether the curve passes over any of the boxes. */
export function crosses(
	curve: Curve,
	boxes: readonly Box[],
	margin = 4,
): boolean {
	if (!boxes.length) return false;
	for (let i = 1; i < 80; i++) {
		const p = pointAt(curve, i / 80);
		if (boxes.some((box) => within(p, box, margin))) return true;
	}
	return false;
}

/** A path through these corners, as cubic segments: straight runs, and each corner rounded. */
export function rounded(points: readonly Point[], radius = 14): Curve {
	// Without repeats, and without corners that are not (three in a line).
	const kept: Point[] = [];
	for (const p of points) {
		const last = kept.at(-1);
		if (last && Math.abs(last.x - p.x) < 0.5 && Math.abs(last.y - p.y) < 0.5)
			continue;
		const before = kept.at(-2);
		if (
			before &&
			last &&
			((Math.abs(before.x - last.x) < 0.5 && Math.abs(last.x - p.x) < 0.5) ||
				(Math.abs(before.y - last.y) < 0.5 && Math.abs(last.y - p.y) < 0.5))
		)
			kept.pop();
		kept.push(p);
	}
	const first = kept[0] ?? { x: 0, y: 0 };
	const out: Point[] = [first];
	const line = (from: Point, to: Point) =>
		out.push(
			{ x: from.x + (to.x - from.x) / 3, y: from.y + (to.y - from.y) / 3 },
			{
				x: from.x + ((to.x - from.x) * 2) / 3,
				y: from.y + ((to.y - from.y) * 2) / 3,
			},
			to,
		);
	let at = first;
	for (let i = 1; i < kept.length - 1; i++) {
		const corner = kept[i] as Point;
		const prev = kept[i - 1] as Point;
		const next = kept[i + 1] as Point;
		const r = Math.min(
			radius,
			Math.hypot(corner.x - prev.x, corner.y - prev.y) / 2,
			Math.hypot(next.x - corner.x, next.y - corner.y) / 2,
		);
		const towards = (from: Point, to: Point, d: number): Point => {
			const length = Math.hypot(to.x - from.x, to.y - from.y) || 1;
			return {
				x: from.x + ((to.x - from.x) * d) / length,
				y: from.y + ((to.y - from.y) * d) / length,
			};
		};
		const a = towards(corner, prev, r);
		const b = towards(corner, next, r);
		line(at, a);
		out.push(
			{
				x: a.x + ((corner.x - a.x) * 2) / 3,
				y: a.y + ((corner.y - a.y) * 2) / 3,
			},
			{
				x: b.x + ((corner.x - b.x) * 2) / 3,
				y: b.y + ((corner.y - b.y) * 2) / 3,
			},
			b,
		);
		at = b;
	}
	const last = kept.at(-1);
	if (last && kept.length > 1) line(at, last);
	return out;
}

/**
 * A line's path: right-angled, with rounded corners, like every other line
 * (one style, one routing). Out of its runtime, along the corridor between
 * the columns, and into the card it reaches; when a straight run would cross
 * a card that is neither of its ends, along the gap between two rows past
 * the cards in its way instead. A line between two cards on one row is
 * straight.
 */
export function routeAround(ends: Ends, others: readonly Box[]): Curve {
	return rounded(routeCorners(ends, others));
}

/** How far out from a card a line turns when it has no corridor to use (a phone's column, a card behind). */
const GUTTER = 28;

/**
 * The corners of a line's path (`routeAround`), from its runtime to the card
 * it reaches, each end moved along its card's edge by the line's spread so
 * lines sharing a card leave and reach it apart, never on top of each other.
 */
export function routeCorners(ends: Ends, others: readonly Box[]): Point[] {
	const spread = ends.spread ?? { source: 0, target: 0 };
	const along = (p: Point, side: Side, by: number): Point =>
		side === "left" || side === "right"
			? { x: p.x, y: p.y + by }
			: { x: p.x + by, y: p.y };
	const s = along(ends.source, ends.sourceSide, spread.source);
	const t = along(ends.target, ends.targetSide, spread.target);
	const clearOf = (a: Point, b: Point) => {
		const box = {
			left: Math.min(a.x, b.x),
			right: Math.max(a.x, b.x),
			top: Math.min(a.y, b.y),
			bottom: Math.max(a.y, b.y),
		};
		return !others.some(
			(o) =>
				box.left < o.right + 6 &&
				o.left - 6 < box.right &&
				box.top < o.bottom + 6 &&
				o.top - 6 < box.bottom,
		);
	};
	const clear = (corners: readonly Point[]) =>
		corners.slice(1).every((p, i) => clearOf(corners[i] as Point, p));
	// Both ends on one side (a phone's column): out beside the cards, along, and back in.
	if (ends.sourceSide === ends.targetSide) {
		const out = ends.sourceSide === "left" ? -1 : 1;
		const x =
			out > 0 ? Math.max(s.x, t.x) + GUTTER : Math.min(s.x, t.x) - GUTTER;
		return [s, { x, y: s.y }, { x, y: t.y }, t];
	}
	// Level and nothing between: straight across.
	if (Math.abs(s.y - t.y) < 1 && clear([s, t])) return [s, t];
	/** Rows a line may run along, nearest its ends first: its ends' own, then each gap above or below a card. */
	const rowsFor = (between: readonly Box[]) =>
		[
			s.y,
			t.y,
			...between.flatMap((box) => [box.top - 16, box.bottom + 16]),
		].sort(
			(a, b) =>
				Math.abs(a - s.y) +
					Math.abs(a - t.y) -
					(Math.abs(b - s.y) + Math.abs(b - t.y)) || a - b,
		);
	if (t.x - s.x >= 2 * GUTTER) {
		const between = others.filter(
			(box) => box.left >= s.x - 1 && box.right <= t.x + 1,
		);
		// The corridor just past the runtime's column, and the one just before the card it reaches.
		const xa = between.length
			? s.x +
				Math.max(12, (Math.min(...between.map((box) => box.left)) - s.x) / 2)
			: (s.x + t.x) / 2;
		const xb = between.length
			? t.x -
				Math.max(12, (t.x - Math.max(...between.map((box) => box.right))) / 2)
			: (s.x + t.x) / 2;
		// One turn down the corridor before the card it reaches, or the one after its runtime.
		for (const x of [xb, xa]) {
			const corners = [s, { x, y: s.y }, { x, y: t.y }, t];
			if (clear(corners)) return corners;
		}
		// Round the cards in the way: along the gap between two rows.
		for (const y of rowsFor(between)) {
			const corners = [
				s,
				{ x: xa, y: s.y },
				{ x: xa, y },
				{ x: xb, y },
				{ x: xb, y: t.y },
				t,
			];
			if (clear(corners)) return corners;
		}
		return [s, { x: xb, y: s.y }, { x: xb, y: t.y }, t];
	}
	// The card it reaches is behind the runtime (its column, or one before): out, along a gap, and in.
	const xr = s.x + GUTTER;
	const xl = t.x - GUTTER;
	const span = others.filter(
		(box) => box.right >= xl - 1 && box.left <= xr + 1,
	);
	for (const y of rowsFor(span)) {
		const corners = [
			s,
			{ x: xr, y: s.y },
			{ x: xr, y },
			{ x: xl, y },
			{ x: xl, y: t.y },
			t,
		];
		if (clear(corners)) return corners;
	}
	const y = (s.y + t.y) / 2;
	return [
		s,
		{ x: xr, y: s.y },
		{ x: xr, y },
		{ x: xl, y },
		{ x: xl, y: t.y },
		t,
	];
}

/** How far apart lines sharing a corridor run, and the most any is moved off its middle. */
const LANE = { gap: 8, most: 12 } as const;

/**
 * Lines routed along the same corridor would run on top of each other: each
 * gets a lane of its own, a few pixels apart, in every stretch of corridor it
 * shares (a run along a column's gap, or a row's). Only the stretches between
 * corners move; a line still leaves and reaches its cards where it did.
 */
export function laned(
	routes: ReadonlyMap<string, readonly Point[]>,
): Map<string, Point[]> {
	const out = new Map([...routes].map(([id, corners]) => [id, [...corners]]));
	for (const axis of ["x", "y"] as const) {
		const across = axis === "x" ? "y" : "x";
		// A stretch: corners i and i + 1 of a line, neither of them an end, level on `axis`.
		const stretches = [...routes].flatMap(([id, corners]) =>
			corners.slice(1, -2).flatMap((a, k) => {
				const i = k + 1;
				const b = corners[i + 1] as Point;
				if (
					Math.abs(a[axis] - b[axis]) > 0.5 ||
					Math.abs(a[across] - b[across]) < 1
				)
					return [];
				return [
					{
						id,
						i,
						at: a[axis],
						from: Math.min(a[across], b[across]),
						to: Math.max(a[across], b[across]),
					},
				];
			}),
		);
		const seen = new Set<(typeof stretches)[number]>();
		for (const stretch of stretches) {
			if (seen.has(stretch)) continue;
			// Everything sharing this stretch of corridor, directly or through another.
			const group = [stretch];
			seen.add(stretch);
			for (let n = 0; n < group.length; n++) {
				const one = group[n] as (typeof stretches)[number];
				for (const other of stretches)
					if (
						!seen.has(other) &&
						other.id !== one.id &&
						Math.abs(other.at - one.at) < 3 &&
						other.from < one.to + 4 &&
						one.from < other.to + 4
					) {
						seen.add(other);
						group.push(other);
					}
			}
			const lines = [...new Set(group.map((g) => g.id))].sort((a, b) => {
				const first = (id: string) =>
					Math.min(...group.filter((g) => g.id === id).map((g) => g.from));
				return first(a) - first(b) || a.localeCompare(b);
			});
			if (lines.length < 2) continue;
			const gap = Math.min(LANE.gap, (2 * LANE.most) / (lines.length - 1));
			for (const g of group) {
				const lane = (lines.indexOf(g.id) - (lines.length - 1) / 2) * gap;
				const corners = out.get(g.id);
				if (!corners) continue;
				for (const j of [g.i, g.i + 1]) {
					const p = corners[j] as Point;
					corners[j] = { ...p, [axis]: g.at + lane };
				}
			}
		}
	}
	return out;
}

/**
 * How far each line leans at its ends: lines that leave one card fan out,
 * in the order of where they go (top to bottom, or left to right), and so
 * do lines that reach one card, in the order of where they come from.
 */
export function spreads(
	lines: readonly {
		readonly id: string;
		readonly source: string;
		readonly target: string;
		/** Where the other end is, to order a card's lines so they do not cross each other. */
		readonly toward: { readonly source: number; readonly target: number };
	}[],
	step = 14,
): ReadonlyMap<string, { readonly source: number; readonly target: number }> {
	const lean = (key: "source" | "target") => {
		const groups = new Map<string, typeof lines>();
		for (const line of lines)
			groups.set(line[key], [...(groups.get(line[key]) ?? []), line]);
		const out = new Map<string, number>();
		for (const group of groups.values()) {
			const order = [...group].sort(
				(a, b) => a.toward[key] - b.toward[key] || a.id.localeCompare(b.id),
			);
			for (const [i, line] of order.entries())
				out.set(line.id, (i - (order.length - 1) / 2) * step);
		}
		return out;
	};
	const source = lean("source");
	const target = lean("target");
	return new Map(
		lines.map((line) => [
			line.id,
			{ source: source.get(line.id) ?? 0, target: target.get(line.id) ?? 0 },
		]),
	);
}

/** Where along its line a label is tried, best first: towards the card it answers, never at either end. */
const STEPS = [
	0.74, 0.66, 0.82, 0.58, 0.88, 0.5, 0.42, 0.34, 0.26, 0.92, 0.18, 0.1,
] as const;
/**
 * Where else along its line a label is tried when every spot above is on a card, on something
 * floating over the canvas, on another label, or out of view: a finer sweep, ranked after them all,
 * so it only ever takes the place of a spot that is not clear.
 */
const SWEEP = Array.from({ length: 37 }, (_, i) => 0.05 + i * 0.025);
const SWEEP_RANK = 200;
/** Closer than this to another line, a label would read as that line's. */
const CLEARANCE = 26;

type Label = {
	readonly x: number;
	readonly y: number;
	readonly w: number;
	readonly h: number;
};
const overlap = (a: Label, b: Label) =>
	Math.abs(a.x - b.x) * 2 < a.w + b.w + 8 &&
	Math.abs(a.y - b.y) * 2 < a.h + b.h + 6;

function distanceTo(curve: Curve, p: Point): number {
	let best = Number.POSITIVE_INFINITY;
	const samples = 40 * Math.max(1, Math.floor((curve.length - 1) / 3));
	for (let i = 0; i <= samples; i++) {
		const q = pointAt(curve, i / samples);
		best = Math.min(best, Math.hypot(q.x - p.x, q.y - p.y));
	}
	return best;
}

/** `at` moved inside `from`..`to` (with a 5 unit margin) by at most just under half of `size`. */
function nudged(at: number, size: number, from: number, to: number): number {
	const room = size / 2 - 4;
	const low = from + size / 2 + 5;
	const high = to - size / 2 - 5;
	if (low > high) return at;
	const inside = Math.min(high, Math.max(low, at));
	return Math.abs(inside - at) <= room ? inside : at;
}

/**
 * Where each line's label sits: on its own line, as near its target end as
 * keeps it off every card (so it never covers a card's words: it sits in a
 * corridor), clear of every other line (so never at a crossing) and of the
 * labels placed before it; when nothing is clear, the least crowded spot.
 */
export function placeLabels(
	lines: readonly {
		readonly id: string;
		readonly curve: Curve;
		/** The label's size, in the canvas's units. */
		readonly size: { readonly w: number; readonly h: number };
	}[],
	cards: readonly Box[] = [],
	/** What the canvas shows, in its units: a label on a line seen there is set whole inside it. */
	visible: Box | null = null,
): ReadonlyMap<string, Point> {
	const placed: Label[] = [];
	const out = new Map<string, Point>();
	const inView = (p: Point, margin = 0) =>
		!!visible &&
		p.x > visible.left + margin &&
		p.x < visible.right - margin &&
		p.y > visible.top + margin &&
		p.y < visible.bottom - margin;
	for (const line of [...lines].sort((a, b) => a.id.localeCompare(b.id))) {
		let best: { point: Point; cost: number } | null = null;
		// A line partly in view keeps its label in view, towards the end that shows, never cut by the edge.
		const seen =
			!!visible &&
			Array.from({ length: 21 }, (_, i) => pointAt(line.curve, i / 20)).some(
				(p) => inView(p),
			);
		const tries = [
			...STEPS.map((t, rank) => ({ t, rank })),
			...SWEEP.map((t) => ({ t, rank: SWEEP_RANK })),
		];
		for (const { t, rank } of tries) {
			const on = pointAt(line.curve, t);
			// A label the edge of the view would cut is nudged in along its line's width, while it still
			// sits on the line (a phone's narrow column leaves little room beside a line).
			const point =
				seen && visible
					? {
							x: nudged(on.x, line.size.w, visible.left, visible.right),
							y: nudged(on.y, line.size.h, visible.top, visible.bottom),
						}
					: on;
			const box = { ...point, ...line.size };
			let cost = rank;
			for (const other of lines) {
				if (other.id === line.id) continue;
				const d = distanceTo(other.curve, point);
				const reach = CLEARANCE + line.size.w / 4;
				if (d < reach) cost += 40 + (reach - d) * 4;
			}
			if (placed.some((p) => overlap(p, box))) cost += 200;
			if (
				seen &&
				!(
					inView({ x: box.x - box.w / 2, y: box.y - box.h / 2 }, 4) &&
					inView({ x: box.x + box.w / 2, y: box.y + box.h / 2 }, 4)
				)
			)
				cost += 1000;
			if (
				// Clear of every card, and of the handles standing out of its edges.
				cards.some(
					(card) =>
						Math.abs(box.x - (card.left + card.right) / 2) * 2 <
							box.w + (card.right - card.left) + 28 &&
						Math.abs(box.y - (card.top + card.bottom) / 2) * 2 <
							box.h + (card.bottom - card.top) + 8,
				)
			)
				cost += 400;
			if (!best || cost < best.cost) best = { point, cost };
		}
		if (best) {
			out.set(line.id, best.point);
			placed.push({ ...best.point, ...line.size });
		}
	}
	return out;
}
