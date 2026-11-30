import type { Point, Positions } from "./layout.ts";
import type { Viewport } from "./viewport.ts";

/**
 * How one environment's canvas was left: where every card was placed (each
 * given its place once, then kept), whether lines are hidden, and the view
 * last left (none while the view is still the automatic one, worked out
 * afresh each visit). The console has no database of its own, so this lives
 * in the browser; anything unreadable is treated as nothing saved.
 */
export type SavedCanvas = {
	readonly positions: Positions;
	readonly hideLinks: boolean;
	readonly viewport?: Viewport | null;
	/**
	 * Read from the old format (version 2), which kept only places chosen by
	 * hand: the canvas is laid out once around them, then saved whole.
	 */
	readonly pins?: boolean;
};

const EMPTY: SavedCanvas = { positions: {}, hideLinks: false, viewport: null };

const isViewport = (value: unknown): value is Viewport =>
	isPoint(value) &&
	Number.isFinite((value as Viewport).zoom) &&
	(value as Viewport).zoom > 0;

/**
 * Where one environment's canvas is kept. A narrow screen's one column and a
 * wide screen's layout are kept apart: a card moved on a phone stays where
 * it was on a desktop. Version 3 keeps every card's place; version 2 kept
 * only those placed by hand (read once, as pins, by `readCanvas`); version 1
 * kept every place under one key for both, and is not read.
 */
export const canvasKey = (
	project: string,
	environment: string,
	narrow = false,
) => `telos.canvas.v3:${project}:${environment}${narrow ? ":narrow" : ""}`;

/** The same canvas's key in version 2, which kept only places chosen by hand. */
const legacyKey = (key: string) =>
	key.replace(/^telos\.canvas\.v3:/u, "telos.canvas.v2:");

const isPoint = (value: unknown): value is Point =>
	typeof value === "object" &&
	value !== null &&
	Number.isFinite((value as Point).x) &&
	Number.isFinite((value as Point).y);

/** Storage may be missing or throw (private windows, blocked site data). */
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function readCanvas(store: Store | undefined, key: string): SavedCanvas {
	try {
		const raw = store?.getItem(key);
		if (raw) return parse(raw);
		// Never seen under this version: places chosen by hand under the last, kept as pins, and the
		// rest laid out once around them. Its view was of a layout that may now differ: not put back.
		const legacy =
			key === legacyKey(key) ? null : store?.getItem(legacyKey(key));
		if (!legacy) return EMPTY;
		const { positions, hideLinks } = parse(legacy);
		return Object.keys(positions).length
			? { positions, hideLinks, viewport: null, pins: true }
			: { ...EMPTY, hideLinks };
	} catch {
		return EMPTY;
	}
}

function parse(raw: string): SavedCanvas {
	const parsed = JSON.parse(raw) as Partial<Record<keyof SavedCanvas, unknown>>;
	const positions =
		typeof parsed.positions === "object" && parsed.positions !== null
			? Object.fromEntries(
					Object.entries(parsed.positions).filter(([, point]) =>
						isPoint(point),
					),
				)
			: {};
	return {
		positions,
		hideLinks: parsed.hideLinks === true,
		viewport: isViewport(parsed.viewport)
			? {
					x: parsed.viewport.x,
					y: parsed.viewport.y,
					zoom: parsed.viewport.zoom,
				}
			: null,
	};
}

export function writeCanvas(
	store: Store | undefined,
	key: string,
	saved: SavedCanvas | null,
): void {
	try {
		if (saved) store?.setItem(key, JSON.stringify(saved));
		else store?.removeItem(key);
	} catch {
		// Not saving only means the layout is worked out again next time.
	}
}

/** `localStorage` when the browser lets the page have it. */
export function browserStore(): Store | undefined {
	try {
		// Through globalThis: this module is also compiled, and tested, without the DOM's types.
		return (globalThis as { readonly localStorage?: Store }).localStorage;
	} catch {
		return undefined;
	}
}
