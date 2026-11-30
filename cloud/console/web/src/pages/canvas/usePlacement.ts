import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CardData, CardNodeType } from "./CardNode.tsx";
import type { Card, Link } from "./graph.ts";
import {
	type Area,
	arrange,
	keptPlaces,
	type Point,
	type Positions,
	readingOrder,
} from "./layout.ts";
import { browserStore, readCanvas, writeCanvas } from "./saved.ts";
import type { UndoHistory } from "./undo.ts";
import type { Viewport } from "./viewport.ts";

export const positionsOf = (from: readonly CardNodeType[]): Positions =>
	Object.fromEntries(from.map((node) => [node.id, node.position]));

/** Cards in the order they read, so Tab moves left to right, then down. */
const inReadingOrder = (nodes: CardNodeType[]): CardNodeType[] => {
	const order = new Map(
		readingOrder(positionsOf(nodes)).map((id, i) => [id, i]),
	);
	return [...nodes].sort(
		(a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0),
	);
};

/** Where cards were shown, and what of that was saved: one side of a move in the history. */
export type Placement = {
	readonly shown: Positions;
	readonly saved: Positions;
};

/**
 * Where each card sits, kept: a card's place is given once and then kept
 * (`arrange`). The first time a canvas is seen in a layout (wide or narrow,
 * kept apart, `storageKey`), the auto layout runs once and every place it
 * gives is saved; after that nothing moves by itself, at any window size,
 * across reloads and visits. A card that arrives (from here, another tab,
 * the CLI) takes a free slot found from the places saved, and that is saved
 * too; one that goes frees its slot; a binding moves nothing. Only Auto
 * layout and Reset lay the canvas out again. Crossing from one layout to the
 * other shows that one as it was left. The view last left is kept beside it.
 */
export function usePlacement({
	storageKey,
	narrow,
	cards,
	links,
	data,
	history,
	visible = () => null,
}: {
	readonly storageKey: (narrow: boolean) => string;
	readonly narrow: boolean;
	readonly cards: readonly Card[];
	readonly links: readonly Link[];
	readonly data: ReadonlyMap<string, CardData>;
	/** Moves join the canvas's one history, beside binding changes. */
	readonly history: Pick<UndoHistory, "record">;
	/** What the person sees of the canvas now, in its units: a card arriving takes a slot in view first. */
	readonly visible?: () => Area | null;
}) {
	const store = useMemo(browserStore, []);
	const key = storageKey(narrow);
	const [saved] = useState(() => readCanvas(store, key));
	const [hideLinks, setHideLinks] = useState(saved.hideLinks);
	// Places chosen by hand under the old rule, read once: the rest is laid out around them, once.
	const pins = useRef(saved.pins === true);
	const stored = useRef<Positions>(saved.positions);
	/** Spots asked for cards not here yet: each is put there when it arrives. */
	const asked = useRef<Record<string, Point>>({});
	// The view last left, put back on the next visit (null: the automatic one, worked out afresh).
	const savedView = useRef<Viewport | null>(saved.viewport ?? null);
	const hideRef = useRef(hideLinks);
	hideRef.current = hideLinks;
	const write = useCallback(
		(positions: Positions, hide: boolean, view: Viewport | null) =>
			writeCanvas(store, key, { positions, hideLinks: hide, viewport: view }),
		[store, key],
	);
	const visibleRef = useRef(visible);
	visibleRef.current = visible;
	const build = useCallback(
		(previous: readonly CardNodeType[]): CardNodeType[] => {
			const kept = new Map(previous.map((node) => [node.id, node]));
			const placed = arrange(cards, links, stored.current, narrow, {
				// A spot asked for (Add database here) is the card's, even close by another.
				shown: { ...asked.current, ...positionsOf(previous) },
				pins: pins.current,
				visible: visibleRef.current(),
			});
			return inReadingOrder(
				cards.flatMap((card) => {
					const cardData = data.get(card.id);
					const position = placed[card.id];
					if (!cardData || !position) return [];
					return [
						{
							...kept.get(card.id),
							id: card.id,
							type: "card" as const,
							position,
							data: cardData,
							selectable: false,
							connectable: cardData.binds || cardData.bindable,
						},
					];
				}),
			);
		},
		[cards, links, data, narrow],
	);
	/** Save every card's place once it is given: a place given is kept. */
	const keep = useCallback(
		(shown: readonly CardNodeType[]) => {
			if (!shown.length) return;
			const now = positionsOf(shown);
			const before = stored.current;
			const fresh =
				pins.current ||
				Object.entries(now).some(([id, at]) => {
					const was = before[id];
					return !was || was.x !== at.x || was.y !== at.y;
				});
			if (!fresh) return;
			pins.current = false;
			stored.current = keptPlaces(before, now);
			write(stored.current, hideRef.current, savedView.current);
		},
		[write],
	);
	const [nodes, setNodes] = useState<CardNodeType[]>(() => build([]));
	const nodesRef = useRef(nodes);
	nodesRef.current = nodes;
	useEffect(() => {
		const next = build(nodesRef.current);
		setNodes(next);
		keep(next);
	}, [build, keep]);
	const persist = useCallback(
		(next: Positions, hide = hideLinks) => {
			stored.current = next;
			pins.current = false;
			write(next, hide, savedView.current);
		},
		[write, hideLinks],
	);
	const persistView = useCallback(
		(view: Viewport | null) => {
			savedView.current = view;
			write(stored.current, hideRef.current, view);
		},
		[write],
	);
	// The layout for the other width: read as it was left there, or laid out once.
	const shownKey = useRef(key);
	const [fitted, setFitted] = useState(false);
	useEffect(() => {
		if (shownKey.current === key) return;
		shownKey.current = key;
		const other = readCanvas(store, key);
		stored.current = other.positions;
		pins.current = other.pins === true;
		savedView.current = other.viewport ?? null;
		setHideLinks(other.hideLinks);
		const next = build([]);
		setNodes(next);
		keep(next);
		setFitted(false);
	}, [key, store, build, keep]);
	// Moves join the canvas's one history, beside binding changes: each entry is where every card
	// was shown before and after, and what was saved of it.
	const moveAllRef = useRef<(next: Placement) => void>(() => undefined);
	const moveAll = (next: Placement) => {
		setNodes((current) =>
			inReadingOrder(
				current.map((node) => ({
					...node,
					position: next.shown[node.id] ?? node.position,
				})),
			),
		);
		persist(next.saved);
	};
	moveAllRef.current = moveAll;
	const record = (before: Placement, after: Placement, label = "move") => {
		history.record({
			label,
			undo: () => {
				moveAllRef.current(before);
				return true;
			},
			redo: () => {
				moveAllRef.current(after);
				return true;
			},
		});
	};
	/** Put the card `id` at `at`, now if it is here, or when it arrives. */
	const placeAt = useCallback((id: string, at: Point) => {
		asked.current = { ...asked.current, [id]: at };
		stored.current = { ...stored.current, [id]: at };
		setNodes((current) =>
			current.map((node) =>
				node.id === id ? { ...node, position: at } : node,
			),
		);
	}, []);
	return {
		nodes,
		setNodes,
		placeAt,
		stored,
		persist,
		savedView,
		persistView,
		moveAll,
		record,
		hideLinks,
		setHideLinks,
		fitted,
		setFitted,
		/** Where cards are shown now, and what of it is saved. */
		now: (): Placement => ({
			shown: positionsOf(nodes),
			saved: stored.current,
		}),
	};
}
