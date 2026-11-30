import type { Card, Link } from "./graph.ts";

export type Point = { readonly x: number; readonly y: number };
export type Positions = Readonly<Record<string, Point>>;

/** The room a card takes when laying out: a little more than it draws, so neighbours never touch. */
export const CARD = { width: 272, height: 132 } as const;
/** One row of the layout's grid, and one column: the gaps between are the corridors lines and their labels run in. */
export const ROW = CARD.height + 32;
export const COLUMN = CARD.width + 136;
/** On a narrow screen cards sit in one column, a little closer. */
const NARROW_ROW = CARD.height + 20;
/** Narrower than this, the canvas lays cards out in one column, top to bottom. */
export const NARROW_WIDTH = 650;
/** How far the canvas zooms either way. */
export const ZOOM = { min: 0.2, max: 2 } as const;
/** How much one press of + or − zooms. */
export const ZOOM_STEP = 1.2;
/** Cards per row, at least, when nothing connects them (a project that only holds resources). */
const PER_ROW = 3;
/** The shape a first layout aims for, wide to tall: about a screen's, 16:10. */
const SHAPE = 1.6;
/** Rows per column a first layout keeps between. */
const ROWS = { min: 3, max: 8 } as const;

/**
 * Rows per column for a first layout of this many cards: whatever makes the
 * whole about 16:10, between 3 and 8. It depends on the cards alone, never
 * on the window, so a first layout is the same on every screen.
 */
export function rowsFor(count: number): number {
	const rows = Math.round(
		Math.sqrt((Math.max(1, count) * COLUMN) / (SHAPE * ROW)),
	);
	return Math.min(ROWS.max, Math.max(ROWS.min, rows));
}

/**
 * Where every card goes when laid out from scratch (the first time a canvas
 * is seen, and Auto layout or Reset), on a grid of columns `rows` cards tall:
 * the application's services in the first column (or columns), then the
 * databases, those a runtime uses first, each in the column nearest its
 * runtimes and as near their row as the grid allows (a column further costs
 * as much as two rows away), so lines run left to right in the corridors
 * between; databases nothing uses fill the slots left after, column by
 * column. With no services the databases fill rows instead. On a narrow
 * screen, one column: the services, then the databases below them.
 */
export function autoLayout(
	cards: readonly Card[],
	links: readonly Link[],
	narrow = false,
	rows = rowsFor(cards.length),
): Positions {
	const services = cards.filter((card) => card.kind === "service");
	const rest = cards.filter((card) => card.kind !== "service");
	if (narrow) {
		// One column, read top to bottom at a size that can be read: the services, then the
		// databases in the order of the services that use them. Lines curve along its right.
		const column = [
			...services,
			...ordered(rest, services, links, rows).map(({ card }) => card),
		];
		return Object.fromEntries(
			column.map((card, i) => [
				card.id,
				{
					x: 0,
					y:
						i * NARROW_ROW + (i >= services.length && services.length ? 24 : 0),
				},
			]),
		);
	}
	if (services.length === 0) {
		const perRow = Math.max(PER_ROW, Math.ceil(rest.length / rows));
		return Object.fromEntries(
			rest.map((card, i) => [
				card.id,
				{ x: (i % perRow) * COLUMN, y: Math.floor(i / perRow) * ROW },
			]),
		);
	}
	const at: Record<string, Point> = {};
	for (const [i, card] of services.entries())
		at[card.id] = { x: Math.floor(i / rows) * COLUMN, y: (i % rows) * ROW };
	const first = Math.ceil(services.length / rows);
	const taken = new Set<string>();
	const slot = (column: number, row: number) => `${column},${row}`;
	const take = (card: Card, column: number, row: number) => {
		taken.add(slot(column, row));
		at[card.id] = { x: column * COLUMN, y: row * ROW };
	};
	const databases = ordered(rest, services, links, rows);
	for (const { card, rank } of databases) {
		if (!Number.isFinite(rank)) continue;
		// In its runtimes' row band, in the nearest column with room there: a column further costs two rows.
		const want = Math.min(rows - 1, Math.max(0, Math.round(rank)));
		let best: { column: number; row: number; cost: number } | null = null;
		for (let column = first; column < first + rest.length + 1; column++) {
			if (best && (column - first) * 2 > best.cost) break;
			for (let row = 0; row < rows; row++) {
				if (taken.has(slot(column, row))) continue;
				const cost = (column - first) * 2 + Math.abs(row - want);
				if (!best || cost < best.cost) best = { column, row, cost };
			}
		}
		if (best) take(card, best.column, best.row);
	}
	// What nothing uses: the first free slots, column by column.
	let next = 0;
	for (const { card, rank } of databases) {
		if (Number.isFinite(rank)) continue;
		while (taken.has(slot(first + Math.floor(next / rows), next % rows)))
			next++;
		take(card, first + Math.floor(next / rows), next % rows);
	}
	return at;
}

/**
 * Databases in the order of the runtimes that use them, by the lines that
 * reach them (a dashed card's too), each ranked by those runtimes' average
 * row within their column of `rows`; the rest follow as given, ranked last.
 * A layout runs once and is then kept, so it follows the bindings of the
 * moment: binding a name elsewhere later moves nothing.
 */
function ordered(
	rest: readonly Card[],
	services: readonly Card[],
	links: readonly Link[],
	rows: number,
): { readonly card: Card; readonly rank: number }[] {
	const row = new Map(services.map((card, i) => [card.id, i % rows]));
	const rank = (card: Card) => {
		const used = [
			...new Set(
				links
					.filter((link) => link.target === card.id)
					.map((link) => link.source),
			),
		]
			.map((source) => row.get(source))
			.filter((r): r is number => r !== undefined);
		return used.length
			? used.reduce((a, b) => a + b, 0) / used.length
			: Number.POSITIVE_INFINITY;
	};
	return rest
		.map((card, i) => ({ card, rank: rank(card), i }))
		.sort((a, b) => a.rank - b.rank || a.i - b.i);
}

const overlaps = (a: Point, b: Point) =>
	Math.abs(a.x - b.x) < CARD.width && Math.abs(a.y - b.y) < CARD.height;

/** How much of `b` a card at `a` covers. */
const cover = (a: Point, b: Point) =>
	Math.max(0, CARD.width - Math.abs(a.x - b.x)) *
	Math.max(0, CARD.height - Math.abs(a.y - b.y));

/**
 * Where a card let go at `at` goes: there, when it covers no other card;
 * otherwise a free slot of the grid of the card it was let go on (the one it
 * covers most): that card's column, a row or more above or below it, or a
 * neighbouring column, whichever is nearest. So it lands in a column and on a
 * row, never a few pixels beside another card.
 */
export function nearestFree(at: Point, others: readonly Point[]): Point {
	const hits = others.filter((other) => overlaps(other, at));
	if (!hits.length) return at;
	const anchor = hits.reduce((best, other) =>
		cover(other, at) > cover(best, at) ? other : best,
	);
	const clear = (spot: Point) => !others.some((other) => overlaps(other, spot));
	const spots: Point[] = [];
	for (const column of [0, -1, 1])
		for (let row = -8; row <= 8; row++)
			spots.push({ x: anchor.x + column * COLUMN, y: anchor.y + row * ROW });
	const free = spots
		.filter(clear)
		.sort(
			(a, b) =>
				Math.hypot(a.x - at.x, a.y - at.y) - Math.hypot(b.x - at.x, b.y - at.y),
		)[0];
	if (free) return free;
	let below = anchor;
	while (!clear(below)) below = { x: below.x, y: below.y + ROW };
	return below;
}

/**
 * The card a new card stands in for: a database added for a declared name
 * takes the place of that name's dashed card, and a deleted database's
 * name takes the place of its card.
 */
export function twinOf(id: string): string | null {
	if (id.startsWith("database:")) return `name:${id.slice("database:".length)}`;
	if (id.startsWith("name:")) return `database:${id.slice("name:".length)}`;
	return null;
}

/** The rows of a grid a spot at `y` sits on (a card moved by hand may sit between two). */
const rowOf = (y: number) => Math.round(y / ROW);

/**
 * Where a card new to a canvas laid out already goes: a free slot found
 * from where the others are, never by moving them. A database a runtime
 * uses goes beside that runtime, in its row band, in the nearest column with
 * room (a column further costs two rows away); a database nothing uses, the
 * first free slot of the database columns, column by column, as many rows
 * tall as the canvas's tallest column; a service, the first free slot of
 * the services' column. On a narrow screen, the first free slot of its one
 * column.
 */
export function freeSlot(
	card: Card,
	links: readonly Link[],
	placed: Readonly<Record<string, Point>>,
	kinds: ReadonlyMap<string, Card["kind"]>,
	narrow = false,
	/** What the person sees of the canvas now (its free area, in the canvas's units), when known. */
	visible: Area | null = null,
): Point {
	const taken = Object.values(placed);
	const clear = (spot: Point) =>
		spot.y >= 0 && !taken.some((other) => overlaps(other, spot));
	if (narrow) {
		for (let i = 0; ; i++) {
			const spot = { x: 0, y: i * NARROW_ROW };
			if (clear(spot)) return spot;
		}
	}
	const of = (kind: (k: Card["kind"]) => boolean) =>
		Object.entries(placed)
			.filter(([id]) => kind(kinds.get(id) ?? "database"))
			.map(([, point]) => point);
	const services = of((k) => k === "service");
	const databases = of((k) => k !== "service");
	const serviceColumn = services.length
		? Math.min(...services.map((p) => p.x))
		: 0;
	const height = Math.max(
		rowsFor(Object.keys(placed).length + 1),
		...taken.map((p) => rowOf(p.y) + 1),
	);
	// The layout as it stands: its rows, and its right-most column. A free slot inside it is taken
	// before the layout grows a row or a column, so a card arriving lands among the others, in view.
	const inRows = Math.max(1, ...taken.map((p) => rowOf(p.y) + 1));
	const right = taken.length ? Math.max(...taken.map((p) => p.x)) : 0;
	const within = (spot: Point) =>
		rowOf(spot.y) < inRows && spot.x <= right + 0.5;
	// A slot inside the layout that shows whole in the view now is taken before one that does not.
	const seen = (spot: Point) =>
		!visible ||
		(spot.x >= visible.left &&
			spot.y >= visible.top &&
			spot.x + CARD.width <= visible.right &&
			spot.y + CARD.height <= visible.bottom);
	if (card.kind === "service") {
		for (let row = 0; ; row++) {
			const spot = { x: serviceColumn, y: row * ROW };
			if (clear(spot)) return spot;
		}
	}
	const users = links
		.filter((link) => link.target === card.id)
		.flatMap((link) =>
			placed[link.source] ? [placed[link.source] as Point] : [],
		);
	if (users.length) {
		const from = {
			x: Math.max(...users.map((p) => p.x)),
			y: users.reduce((sum, p) => sum + p.y, 0) / users.length,
		};
		let best: { spot: Point; cost: number } | null = null;
		for (let column = 1; column <= taken.length + 1; column++) {
			if (best && (column - 1) * 2 > best.cost) break;
			for (let row = 0; row < height; row++) {
				const spot = { x: from.x + column * COLUMN, y: row * ROW };
				const cost =
					(column - 1) * 2 +
					Math.abs(row * ROW - from.y) / ROW +
					(within(spot) ? (seen(spot) ? 0 : UNSEEN) : OUTSIDE);
				if ((!best || cost < best.cost) && clear(spot)) best = { spot, cost };
			}
		}
		if (best) return best.spot;
	}
	const start = databases.length
		? Math.min(...databases.map((p) => p.x))
		: services.length
			? serviceColumn + COLUMN
			: 0;
	for (let x = start; x <= right + 0.5; x += COLUMN)
		for (let row = 0; row < inRows; row++) {
			const spot = { x, y: row * ROW };
			if (clear(spot) && seen(spot)) return spot;
		}
	for (let x = start; x <= right + 0.5; x += COLUMN)
		for (let row = 0; row < inRows; row++) {
			const spot = { x, y: row * ROW };
			if (clear(spot)) return spot;
		}
	for (let i = 0; ; i++) {
		const spot = {
			x: start + Math.floor(i / height) * COLUMN,
			y: (i % height) * ROW,
		};
		if (clear(spot)) return spot;
	}
}

/** What a slot outside the layout as it stands costs, beyond its distance: more than any inside. */
const OUTSIDE = 1000;
/** What a slot inside the layout but not in view costs: more than any in view, less than outside. */
const UNSEEN = 100;

/** A rectangle in the canvas's units. */
export type Area = {
	readonly left: number;
	readonly top: number;
	readonly right: number;
	readonly bottom: number;
};

/**
 * Where every card is: a card's place is given once and then kept. The
 * first time a canvas is seen (nothing saved for any card on it, or only
 * `pins`, places someone chose under the old rule), the auto layout places
 * every card not pinned, and the caller saves all of it. After that a card
 * stays where it was shown (`shown`) or saved (`saved`), whatever the
 * bindings or the window; a card new to it takes the place of the card it
 * stands in for when that one is gone (a database added for a declared
 * name, its dashed card's), or else a free slot (`freeSlot`). Saved places
 * of cards not here (deleted, or gone a moment) take no room, so a removed
 * card frees its slot; one that comes back gets its place again while that
 * is still free.
 */
export function arrange(
	cards: readonly Card[],
	links: readonly Link[],
	saved: Positions,
	narrow = false,
	{
		shown = {},
		pins = false,
		visible = null,
	}: {
		/** Where cards are drawn now: kept as they are. */
		readonly shown?: Positions;
		/** `saved` holds only places chosen by hand, under the old rule: lay the rest out once. */
		readonly pins?: boolean;
		/** What the person sees now: a free slot in view is taken before one out of it. */
		readonly visible?: Area | null;
	} = {},
): Positions {
	const here = new Set(cards.map((card) => card.id));
	const kinds = new Map(cards.map((card) => [card.id, card.kind]));
	const placed: Record<string, Point> = {};
	const clear = (spot: Point) =>
		!Object.values(placed).some((other) => overlaps(other, spot));
	for (const card of cards) {
		const at = shown[card.id];
		if (at) placed[card.id] = at;
	}
	const known = (card: Card) => {
		const twin = twinOf(card.id);
		// A card standing in for one gone takes its place: its own, older place is stale.
		return (
			(twin && !here.has(twin) ? saved[twin] : undefined) ?? saved[card.id]
		);
	};
	const first = !pins && Object.keys(placed).length === 0 && !cards.some(known);
	for (const card of cards) {
		if (placed[card.id]) continue;
		const at = known(card);
		if (at && clear(at)) placed[card.id] = at;
	}
	const rest = cards.filter((card) => !placed[card.id]);
	if (first || pins) {
		// Laid out once: where the auto layout puts each card, or the nearest free slot to it.
		const auto = autoLayout(cards, links, narrow);
		for (const { card, at } of rest
			.map((card) => ({ card, at: auto[card.id] ?? { x: 0, y: 0 } }))
			.sort((a, b) => a.at.x - b.at.x || a.at.y - b.at.y))
			placed[card.id] = clear(at)
				? at
				: freeSlot(card, links, placed, kinds, narrow);
		return placed;
	}
	// New here: services first, then databases a runtime uses, then the rest.
	const order = (card: Card) =>
		card.kind === "service"
			? 0
			: links.some((link) => link.target === card.id)
				? 1
				: 2;
	for (const card of [...rest].sort((a, b) => order(a) - order(b)))
		placed[card.id] = freeSlot(card, links, placed, kinds, narrow, visible);
	return placed;
}

/**
 * What to save after cards were placed: every card's place now, and the
 * places of cards not here (to give back if they return), less any such
 * place a card now covers.
 */
export function keptPlaces(saved: Positions, placed: Positions): Positions {
	const spots = Object.values(placed);
	return {
		...Object.fromEntries(
			Object.entries(saved).filter(
				([id, at]) => !placed[id] && !spots.some((spot) => overlaps(spot, at)),
			),
		),
		...placed,
	};
}

/**
 * The order cards are reached with Tab: as they read, left to right along
 * each row, rows top to bottom. Cards whose tops are within half a card of
 * each other share a row.
 */
export function readingOrder(positions: Positions): string[] {
	const entries = Object.entries(positions).sort(([, a], [, b]) => a.y - b.y);
	const rows: [string, Point][][] = [];
	for (const entry of entries) {
		const row = rows.at(-1);
		if (row?.[0] && entry[1].y - row[0][1].y < CARD.height / 2) row.push(entry);
		else rows.push([entry]);
	}
	return rows.flatMap((row) =>
		row.sort(([, a], [, b]) => a.x - b.x).map(([id]) => id),
	);
}
