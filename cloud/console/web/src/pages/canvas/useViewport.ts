import { type ReactFlowInstance, useOnViewportChange } from "@xyflow/react";
import {
	type RefObject,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import type { CardNodeType } from "./CardNode.tsx";
import { ENVIRONMENT_CARD } from "./graph.ts";
import { CARD, NARROW_WIDTH, twinOf, ZOOM } from "./layout.ts";
import {
	baseView,
	boundsOf,
	firstView,
	fitAll,
	freeArea,
	inside,
	intersects,
	type Overlay,
	onScreen,
	panToShow,
	type Rect,
	restorable,
	sameView,
	type Viewport,
} from "./viewport.ts";

/** The automatic rule a view was last set by: first paint (and Auto layout, Reset) or Fit. */
type Rule = "first" | "fit";

/** How much taller the summary may grow (one line) and still cover no card the view was set around. */
const CORNER_GROWTH = 32;

/** Where toasts over a canvas sit on the page, and how tall two of two lines each are. */
const TOAST_ZONE = { top: 148, height: 2 * 60 + 8 } as const;

/** How long a card that arrived from elsewhere stays lit. */
const ARRIVED_MS = 2400;

/** What a drawer as wide as the canvas (a phone's) covers: everything, so there is nothing to pan beside it. */
const COVERING = 80;

/**
 * Where what floats over the canvas is, relative to it, and the free area
 * left. The summary is measured as it is when shown whole (`cornerFull`
 * while it is folded to a pill), so a fit leaves room for it either way.
 */
export function measureFree(
	container: HTMLElement | null,
	cornerFull: Rect | null,
	folded: boolean,
	/** The canvas as a plain visit has it: a drawer open counts for nothing. */
	plain = false,
): { readonly free: Rect; readonly covered: boolean } | null {
	if (!container) return null;
	const box = container.getBoundingClientRect();
	const rel = (r: DOMRect): Rect => ({
		left: r.left - box.left,
		top: r.top - box.top,
		right: r.right - box.left,
		bottom: r.bottom - box.top,
	});
	const rect = (selector: string) => {
		const element = container.querySelector(selector);
		return element ? rel(element.getBoundingClientRect()) : null;
	};
	const overlays: Overlay[] = [];
	const corner = (folded && cornerFull) || cornerRect(container);
	// With room for one more line: a deploy's progress, or a notice, arriving after the view is set.
	if (corner)
		overlays.push({
			side: "top",
			rect: { ...corner, bottom: corner.bottom + CORNER_GROWTH },
		});
	// Where toasts about the canvas show (`.toasts` over a canvas, in styles.css: 9.25rem from the top,
	// at most two, of at most two lines): kept free, so a toast covers no card in an automatic view.
	if (box.width >= NARROW_WIDTH && box.top < TOAST_ZONE.top + TOAST_ZONE.height)
		overlays.push({
			side: "top",
			rect: {
				left: box.width / 2 - 200,
				top: Math.max(0, TOAST_ZONE.top - box.top),
				right: box.width / 2 + 200,
				bottom: TOAST_ZONE.top + TOAST_ZONE.height - box.top,
			},
		});
	const add = rect(".canvas-add-button");
	if (add) overlays.push({ side: "top", rect: add });
	const controls = rect(".canvas-controls");
	// Controls in a column sit to the left of the cards; in a row (a phone's), below them.
	if (controls)
		overlays.push({
			side:
				controls.right - controls.left > controls.bottom - controls.top
					? "bottom"
					: "left",
			rect: controls,
		});
	const bar = rect(".canvas-pending-bar");
	if (bar) overlays.push({ side: "bottom", rect: bar });
	const credit = rect(".canvas-attribution");
	if (credit) overlays.push({ side: "bottom", rect: credit });
	// The drawer by its layout, not its slide-in animation's frame.
	const drawer = plain
		? null
		: container.querySelector<HTMLElement>(".canvas-drawer");
	const covered = !!drawer && drawer.offsetWidth >= box.width - COVERING;
	if (drawer && !covered)
		overlays.push({
			side: "right",
			rect: {
				left: drawer.offsetLeft,
				top: drawer.offsetTop,
				right: drawer.offsetLeft + drawer.offsetWidth,
				bottom: drawer.offsetTop + drawer.offsetHeight,
			},
		});
	return {
		free: freeArea({ width: box.width, height: box.height }, overlays),
		covered,
	};
}

/** The summary and the notices under it, as drawn: the corner's own box is wider than what shows. */
function cornerRect(container: HTMLElement): Rect | null {
	const box = container.getBoundingClientRect();
	const parts = [...(container.querySelector(".canvas-corner")?.children ?? [])]
		.map((element) => element.getBoundingClientRect())
		.filter((r) => r.width > 0 && r.height > 0)
		.map((r) => ({
			left: r.left - box.left,
			top: r.top - box.top,
			right: r.right - box.left,
			bottom: r.bottom - box.top,
		}));
	return boundsOf(parts);
}

/**
 * The canvas's one viewport policy (`viewport.ts`), applied: the first paint,
 * Fit, the automatic view after Auto layout or Reset, the least pan that
 * shows a card selected or asked for here, put back when its drawer closes
 * unless moved by hand meanwhile, a resize of a view nobody has moved, the
 * view kept for the next visit, and whether a card sits under the summary
 * (which then folds to a pill). Nothing else moves the view.
 */
export function useViewport({
	flow,
	container,
	nodes,
	initialized,
	fitted,
	setFitted,
	selected,
	narrow,
	savedView,
	persistView,
	duration,
	expected = () => true,
	focus = null,
}: {
	readonly flow: ReactFlowInstance;
	readonly container: RefObject<HTMLDivElement | null>;
	readonly nodes: readonly CardNodeType[];
	readonly initialized: boolean;
	readonly fitted: boolean;
	readonly setFitted: (fitted: boolean) => void;
	readonly selected: string | null;
	readonly narrow: boolean;
	/** The view last left here, to put back on the first paint when a card would show in it. */
	readonly savedView: RefObject<Viewport | null>;
	readonly persistView: (view: Viewport | null) => void;
	readonly duration: number;
	/**
	 * Whether a card that arrives was asked for here (added, undone or done again): only those are
	 * panned to. One that arrives from elsewhere (another tab, the CLI) takes its slot where it is,
	 * lit for a moment, and the view stays where the person left it.
	 */
	readonly expected?: (id: string) => boolean;
	/**
	 * The card to show first when not every card fits the first view: what blocks a deploy, or the
	 * first change waiting on one. A wide screen's first view pans from the top left to show it.
	 */
	readonly focus?: string | null;
}) {
	// The automatic view last set, while the view is still exactly that: a resize sets it again.
	const auto = useRef<{ readonly rule: Rule; readonly view: Viewport } | null>(
		null,
	);
	const cornerFull = useRef<Rect | null>(null);
	const [folded, setFolded] = useState(false);
	const foldedRef = useRef(false);
	const narrowRef = useRef(narrow);
	narrowRef.current = narrow;

	const cards = useCallback(
		(): { readonly id: string; readonly rect: Rect }[] =>
			flow.getNodes().flatMap((node) => {
				const w = node.measured?.width;
				const h = node.measured?.height;
				if (!w || !h) return [];
				const { x, y } = node.position;
				return [
					{
						id: node.id,
						rect: { left: x, top: y, right: x + w, bottom: y + h },
					},
				];
			}),
		[flow],
	);
	const free = useCallback(
		(plain = false) =>
			measureFree(
				container.current,
				cornerFull.current,
				foldedRef.current,
				plain,
			),
		[container],
	);
	const focusRef = useRef(focus);
	focusRef.current = focus;
	/** The view an automatic rule gives now, or null with nothing to show. */
	const viewBy = useCallback(
		(rule: Rule, plain = false): Viewport | null => {
			const all = cards();
			const content = boundsOf(all.map((card) => card.rect));
			const room = free(plain);
			if (!content || !room) return null;
			// A phone's Fit is its first paint: the column at a readable size, from its top.
			if (rule === "fit" && !narrowRef.current)
				return fitAll(content, room.free, ZOOM.min);
			// A wide screen's first view shows the card that matters first, when not all fit.
			const shown = narrowRef.current
				? undefined
				: all.find((card) => card.id === focusRef.current);
			return firstView(content, room.free, {
				narrow: narrowRef.current,
				focus: shown?.rect,
			});
		},
		[cards, free],
	);
	const apply = useCallback(
		(rule: Rule, ms: number, plain = false) => {
			const view = viewBy(rule, plain);
			if (!view) return;
			auto.current = { rule, view };
			void flow.setViewport(view, { duration: ms });
		},
		[flow, viewBy],
	);

	// Whether a card sits under the summary as shown whole: then it folds to a pill (whole again on
	// hover, focus, or a tap). Measured unfolded, so folding does not unfold it again.
	const frame = useRef(0);
	const checkFold = useCallback(() => {
		cancelAnimationFrame(frame.current);
		frame.current = requestAnimationFrame(() => {
			const element = container.current;
			if (!element) return;
			if (!foldedRef.current) cornerFull.current = cornerRect(element);
			const corner = cornerFull.current;
			if (!corner) return;
			const view = flow.getViewport();
			const under = cards().some(({ rect }) =>
				intersects(
					{
						left: rect.left * view.zoom + view.x,
						top: rect.top * view.zoom + view.y,
						right: rect.right * view.zoom + view.x,
						bottom: rect.bottom * view.zoom + view.y,
					},
					corner,
				),
			);
			if (under !== foldedRef.current) {
				foldedRef.current = under;
				setFolded(under);
			}
		});
	}, [container, flow, cards]);
	useOnViewportChange({ onChange: checkFold });
	useEffect(() => () => cancelAnimationFrame(frame.current), []);

	// First paint: once the cards are measured, the view last left here, or the automatic one, as a
	// plain visit has them whether or not the address opens a drawer (a deep link, reached by Back too):
	// the card it opens is then brought beside the drawer by the least pan, which closing takes back.
	const known = useRef<Set<string> | null>(null);
	useEffect(() => {
		if (!initialized || fitted) return;
		const all = cards();
		const room = free(true);
		const saved = savedView.current;
		if (
			room &&
			restorable(
				saved,
				all.map((card) => card.rect),
				room.free,
				ZOOM,
			)
		) {
			auto.current = null;
			void flow.setViewport(saved, { duration: 0 });
		} else apply("first", 0, true);
		known.current = new Set(all.map((card) => card.id));
		setFitted(true);
		checkFold();
	}, [
		initialized,
		fitted,
		cards,
		free,
		apply,
		flow,
		savedView,
		setFitted,
		checkFold,
	]);

	// The automatic pans made while a drawer is open: the view before the first and after the last,
	// and the cards that arrived meanwhile. Closing the drawer goes back to the view before, unless
	// the person moved it since; then pans only as far as shows a card that arrived.
	const opened = useRef<{
		readonly before: Viewport;
		after: Viewport;
		readonly added: Set<string>;
		/** Cards that arrived from elsewhere meanwhile: not panned to, but not left cut off on closing. */
		readonly elsewhere: Set<string>;
	} | null>(null);
	// The card the last action asked for here (added, an add undone or done again, Keep it): once the
	// drawer closes and the view goes back, it is still whole in the free area.
	const lastAsked = useRef<string | null>(null);
	// Until when an automatic pan is still animating: the view it is going to counts as the view now.
	const animating = useRef(0);
	const selectedRef = useRef(selected);
	selectedRef.current = selected;
	const expectedRef = useRef(expected);
	expectedRef.current = expected;
	/** The view now, or where the automatic pan under way is taking it. */
	const viewNow = useCallback(
		(): Viewport =>
			opened.current && animating.current > Date.now()
				? opened.current.after
				: flow.getViewport(),
		[flow],
	);
	/** Move the view by itself (never a zoom), noting it while a drawer is open so closing can undo it. */
	const panTo = useCallback(
		(from: Viewport, next: Viewport) => {
			// The automatic view stays on record: once the drawer closes and the view is back, it is
			// that view again (a resize works it out afresh, the next visit is not handed it as saved).
			if (selectedRef.current) {
				if (opened.current) opened.current.after = next;
				else
					opened.current = {
						before: from,
						after: next,
						added: new Set(),
						elsewhere: new Set(),
					};
			} else auto.current = null;
			animating.current = Date.now() + duration + 60;
			void flow.setViewport(next, { duration }).then(() => {
				// Where it ended up (the canvas's pan limits may stop it short): what closing compares with.
				const session = opened.current;
				if (session && session.after === next)
					session.after = flow.getViewport();
			});
		},
		[flow, duration],
	);

	/** Pan by the least amount that shows these cards whole in the free area, once they are measured. */
	const reveal = useCallback(
		(ids: readonly string[]) => {
			let tries = 0;
			let timer = setTimeout(function run() {
				const shown = cards().filter((card) => ids.includes(card.id));
				// A card just added arrives a moment after its drawer opens: wait for it, a little while.
				if (shown.length < ids.length && tries++ < 30) {
					timer = setTimeout(run, 100);
					return;
				}
				const target = boundsOf(shown.map((card) => card.rect));
				const room = free();
				if (!target || !room || room.covered) return;
				const now = viewNow();
				const next = panToShow(now, target, room.free);
				if (next === now) return;
				panTo(now, next);
			}, 30);
			return () => clearTimeout(timer);
		},
		[cards, free, viewNow, panTo],
	);

	/** Closing a drawer: the view it moved to goes back, and then only as far as shows what arrived. */
	const restore = useCallback(() => {
		const was = opened.current;
		opened.current = null;
		const asked = lastAsked.current;
		lastAsked.current = null;
		if (!was) return;
		const now = flow.getViewport();
		if (!(animating.current > Date.now()) && !sameView(now, was.after)) return;
		const room = free();
		const arrived = boundsOf(
			cards()
				// Still wanted: not one taken back (an add undone) since.
				.filter(
					(card) => was.added.has(card.id) && expectedRef.current(card.id),
				)
				.map((card) => card.rect),
		);
		let next =
			arrived && room ? panToShow(was.before, arrived, room.free) : was.before;
		// A card that arrived from elsewhere meanwhile and would be cut by the edge of the view put
		// back is brought whole into it, by the least pan (one wholly out of view stays so).
		if (room) {
			const cut = cards()
				.filter((card) => was.elsewhere.has(card.id))
				.map((card) => card.rect)
				.filter((rect) => {
					const seen = onScreen(next, rect);
					return intersects(seen, room.free) && !inside(seen, room.free);
				});
			const around = boundsOf(cut);
			if (around) next = panToShow(next, around, room.free);
			// The card the last action asked for, whole: the least pan (never a zoom) that shows it.
			const wanted = cards().find((card) => card.id === asked);
			if (wanted && !inside(onScreen(next, wanted.rect), room.free))
				next = panToShow(next, wanted.rect, room.free);
		}
		if (sameView(next, now)) return;
		if (!sameView(next, was.before)) auto.current = null;
		animating.current = Date.now() + duration + 60;
		void flow.setViewport(next, { duration });
	}, [flow, free, cards, duration]);

	// Selecting a card: no zoom, only the least pan that shows it whole beside the drawer. Closing
	// moves nothing, and gives focus back to the card that was open (or, gone with it, the canvas).
	const lastSelected = useRef<string | null>(null);
	useEffect(() => {
		const previous = lastSelected.current;
		lastSelected.current = selected;
		if (!selected) {
			const active = document.activeElement;
			if (previous && (!active || active === document.body))
				(
					container.current?.querySelector<HTMLButtonElement>(
						`[data-card-open="${CSS.escape(previous)}"]`,
					) ?? container.current
				)?.focus({ preventScroll: true });
			// Once the drawer is gone, so the free area is measured without it, and the cards have
			// caught up (a card undone away as its drawer closed is not shown again).
			if (previous) {
				const timer = setTimeout(() => {
					restore();
					// The card it went back to may have gone a moment after (cancelled, deleted elsewhere).
					if (
						!document.activeElement ||
						document.activeElement === document.body
					)
						container.current?.focus({ preventScroll: true });
				}, 120);
				return () => clearTimeout(timer);
			}
			return;
		}
		// Another card opened is a newer action than the one that asked for a card.
		if (lastAsked.current !== selected) lastAsked.current = null;
		if (!fitted || selected === ENVIRONMENT_CARD) return;
		return reveal([selected]);
	}, [selected, fitted, reveal, restore, container]);

	/** A card that arrived from elsewhere is lit a moment where it landed; the view does not move. */
	const light = useCallback(
		(ids: readonly string[]) => {
			requestAnimationFrame(() => {
				for (const id of ids) {
					const element = container.current?.querySelector<HTMLElement>(
						`.react-flow__node[data-id="${CSS.escape(id)}"] .canvas-card`,
					);
					if (!element) continue;
					element.dataset.arrived = "";
					setTimeout(() => {
						delete element.dataset.arrived;
					}, ARRIVED_MS);
				}
			});
		},
		[container],
	);
	// A card arriving (added, from a suggestion, undone or redone back): the least pan that shows it.
	// One standing in for a card that went (a database for its dashed name) is not new.
	useEffect(() => {
		const ids = new Set(nodes.map((node) => node.id));
		// A card that arrived while a drawer was open and has gone again: nothing to keep in view.
		for (const id of opened.current?.added ?? [])
			if (!ids.has(id)) opened.current?.added.delete(id);
		for (const id of opened.current?.elsewhere ?? [])
			if (!ids.has(id)) opened.current?.elsewhere.delete(id);
		const before = known.current;
		if (!fitted || !before) return;
		known.current = ids;
		const arrived = [...ids].filter((id) => {
			if (before.has(id)) return false;
			const twin = twinOf(id);
			return !(twin && before.has(twin) && !ids.has(twin));
		});
		checkFold();
		if (!arrived.length) return;
		const mine = arrived.filter((id) => expectedRef.current(id));
		const elsewhere = arrived.filter((id) => !mine.includes(id));
		if (elsewhere.length) light(elsewhere);
		// Arriving while a drawer is open: closing it keeps a card asked for here in view, and leaves
		// none from elsewhere cut by the edge.
		if (selectedRef.current && !opened.current) {
			const now = flow.getViewport();
			opened.current = {
				before: now,
				after: now,
				added: new Set(),
				elsewhere: new Set(),
			};
		}
		if (selectedRef.current)
			for (const id of elsewhere) opened.current?.elsewhere.add(id);
		if (!mine.length) return;
		for (const id of mine) opened.current?.added.add(id);
		return reveal(mine);
	}, [nodes, fitted, reveal, checkFold, light, flow]);

	// A resize: only a view still exactly as an automatic rule left it is worked out again by it.
	useEffect(() => {
		const element = container.current;
		if (!element || typeof ResizeObserver === "undefined") return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let last = element.getBoundingClientRect();
		const observer = new ResizeObserver(() => {
			const box = element.getBoundingClientRect();
			if (box.width === last.width && box.height === last.height) return;
			last = box;
			clearTimeout(timer);
			timer = setTimeout(() => {
				const was = auto.current;
				if (was && sameView(flow.getViewport(), was.view)) apply(was.rule, 0);
				checkFold();
			}, 120);
		});
		observer.observe(element);
		return () => {
			observer.disconnect();
			clearTimeout(timer);
		};
	}, [container, flow, apply, checkFold]);

	// The view is kept for the next visit once it is not the automatic one, and always as the person
	// left it: never with a drawer's automatic pan in it (`baseView`), whether it is saved as a move
	// ends, as the page is left, or as the canvas goes (another tab, another environment).
	const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
		undefined,
	);
	const fittedRef = useRef(fitted);
	fittedRef.current = fitted;
	const kept = useCallback((): Viewport | null => {
		const base = baseView(viewNow(), opened.current);
		const was = auto.current;
		return was && sameView(base, was.view)
			? null
			: { x: base.x, y: base.y, zoom: base.zoom };
	}, [viewNow]);
	const keptRef = useRef(kept);
	keptRef.current = kept;
	// A save waiting on its timer: what leaving the page, or the canvas, saves at once.
	const pending = useRef(false);
	const onMoveEnd = useCallback(() => {
		clearTimeout(saveTimer.current);
		pending.current = true;
		saveTimer.current = setTimeout(() => {
			pending.current = false;
			persistView(kept());
		}, 250);
	}, [persistView, kept]);
	useEffect(() => {
		// A save still waiting is made now, before the page goes or the canvas stops being this one
		// (its key changes): never a view with a drawer's pan in it, and nothing else is rewritten.
		const flush = () => {
			clearTimeout(saveTimer.current);
			if (pending.current && fittedRef.current) persistView(keptRef.current());
			pending.current = false;
		};
		window.addEventListener("pagehide", flush);
		return () => {
			window.removeEventListener("pagehide", flush);
			flush();
			// Another canvas (environment, or width) starts with nothing outstanding.
			opened.current = null;
			auto.current = null;
			animating.current = 0;
		};
	}, [persistView]);

	return {
		/** Whether a card sits under the summary: it folds to a pill. */
		folded,
		/**
		 * The card the last action asked for here (added, an add undone or done again, Keep it): shown
		 * whole now by the least pan when no drawer is open, and kept whole when the open one closes.
		 */
		keepInView: useCallback(
			(id: string) => {
				lastAsked.current = id;
				if (!selectedRef.current) return reveal([id]);
				return undefined;
			},
			[reveal],
		),
		/** Moved by hand (a drag, the wheel, a pinch, a zoom key or button): no automatic view any more. */
		byHand: useCallback(() => {
			auto.current = null;
			// The person moved it: closing the drawer leaves the view where they put it.
			opened.current = null;
			animating.current = 0;
		}, []),
		/** Explicit Fit: every card in the free area, below a readable zoom if need be. */
		fit: useCallback(
			(animate = true) =>
				requestAnimationFrame(() => apply("fit", animate ? duration : 0)),
			[apply, duration],
		),
		/**
		 * After Reset (`reset`): the automatic view of the cards where they now are. After Auto
		 * layout: the automatic rule that set the view, while the view is still exactly what it
		 * left (a Fit stays a Fit: everything shown); otherwise the zoom is kept and the view pans
		 * by the least amount that brings the layout's top left card in.
		 */
		relaid: useCallback(
			(reset: boolean) => {
				const was = auto.current;
				const rule: Rule | null = reset
					? "first"
					: was && sameView(flow.getViewport(), was.view)
						? was.rule
						: null;
				// Once the cards have been drawn where they now are.
				requestAnimationFrame(() =>
					requestAnimationFrame(() => {
						if (rule) return apply(rule, duration);
						const content = boundsOf(cards().map((card) => card.rect));
						const room = free();
						if (!content || !room || room.covered) return;
						const corner = {
							left: content.left,
							top: content.top,
							right: content.left + CARD.width,
							bottom: content.top + CARD.height,
						};
						const now = flow.getViewport();
						const next = panToShow(now, corner, room.free);
						if (next !== now) void flow.setViewport(next, { duration });
					}),
				);
			},
			[apply, duration, flow, cards, free],
		),
		onMoveEnd,
	};
}
