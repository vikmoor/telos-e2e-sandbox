import {
	applyNodeChanges,
	Background,
	BackgroundVariant,
	type ConnectionLineComponentProps,
	type Edge,
	type NodeChange,
	ReactFlow,
	ReactFlowProvider,
	useNodesInitialized,
	useReactFlow,
	useStoreApi,
} from "@xyflow/react";
import "@xyflow/react/dist/base.css";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	BindingEdge,
	type CardActions,
	CardActionsContext,
	type CardData,
	CardNode,
	type CardNodeType,
	LineStoreContext,
} from "./CardNode.tsx";
import { Controls } from "./Controls.tsx";
import { useFocusRescue } from "./useFocusRescue.ts";
import { useLineView } from "./useLineView.ts";
import { type Placement, positionsOf, usePlacement } from "./usePlacement.ts";
import { FitIcon, LayoutIcon } from "./icons.tsx";
import { Menu, type MenuItem } from "./Menu.tsx";
import { editable } from "./Drawer.tsx";
import type { Card, Link } from "./graph.ts";
import { pathOf, rounded, routeCorners, type Side } from "./lines.ts";
import {
	type Area,
	autoLayout,
	CARD,
	NARROW_WIDTH,
	nearestFree,
	type Point,
	ZOOM,
	ZOOM_STEP,
} from "./layout.ts";
import type { UndoHistory } from "./undo.ts";
import { measureFree, useViewport } from "./useViewport.ts";

const nodeTypes = { card: CardNode };

const edgeTypes = { binding: BindingEdge };

/**
 * The line being drawn, in the style it will have once made: right-angled with rounded corners, out
 * of its runtime's side and into the pointer from the side facing it.
 */
function DrawingLine({ fromX, fromY, toX, toY, fromPosition }: ConnectionLineComponentProps) {
	const sourceSide = (fromPosition ?? "right") as Side;
	const curve = rounded(
		routeCorners(
			{
				id: "drawing",
				source: { x: fromX, y: fromY },
				target: { x: toX, y: toY },
				sourceSide,
				targetSide: toX >= fromX ? "left" : "right",
			},
			[],
		),
	);
	return (
		<path
			className="canvas-drawing-line"
			d={pathOf(curve)}
			fill="none"
			stroke="var(--accent)"
			strokeWidth={2}
			strokeDasharray="6 4"
		/>
	);
}

/** A finger is the main way to point: a swipe on a card pans rather than drags it. */
const touchFirst = () =>
	typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

const reducedMotion = () =>
	typeof matchMedia === "function" &&
	matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Undo and Redo leave focus where it was: when what had it goes or is disabled by the step (a form
 * closed, the Undo button with nothing left to undo), it moves to the open drawer, or the canvas,
 * rather than falling to the page.
 */
export async function keepingFocus(step: Promise<unknown>, canvas: HTMLElement | null) {
	const before = document.activeElement;
	await step;
	requestAnimationFrame(() => {
		const now = document.activeElement;
		if (now && now !== document.body) return;
		if (before instanceof HTMLElement && before !== document.body && before.isConnected && !before.matches(":disabled")) {
			before.focus({ preventScroll: true });
			return;
		}
		const heading = canvas?.querySelector<HTMLElement>(".canvas-drawer h2");
		(heading ?? canvas)?.focus({ preventScroll: true });
	});
}

/** Whether a key press belongs to a field or a dialog rather than to the canvas. */
export const typing = (event: KeyboardEvent) =>
	editable(event.target) || document.querySelector("dialog[open]") !== null;

export type SurfaceProps = {
	/** Where its layout is kept: one per project and environment, and apart for a narrow screen's. */
	readonly storageKey: (narrow: boolean) => string;
	readonly cards: readonly Card[];
	readonly links: readonly Link[];
	readonly data: ReadonlyMap<string, CardData>;
	/** Each line's state, by link id. */
	readonly linkState: (link: Link) => {
		readonly pending: boolean;
		readonly missing: boolean;
		readonly saving: boolean;
	};
	readonly readOnly: boolean;
	/** A change of bindings is being saved: no line may be drawn or removed until it lands. */
	readonly busy: boolean;
	readonly selected: string | null;
	readonly drawerId: string;
	readonly onOpen: (id: string) => void;
	readonly onClose: () => void;
	readonly onMenu: CardActions["menu"];
	readonly onUnbind: CardActions["unbind"];
	readonly drop: CardActions["drop"];
	readonly onConnect: (
		source: string,
		target: string,
		at: { readonly x: number; readonly y: number },
	) => void;
	/** A line let go over a card it may not end on. */
	readonly onRefused: (
		source: string,
		target: string,
		at: { readonly x: number; readonly y: number },
	) => void;
	readonly embedded?: boolean | undefined;
	/** The canvas's one history of moves and binding changes; moves are recorded here. */
	readonly history: UndoHistory;
	/** What the empty canvas's right-click menu offers first, at a point on the canvas; Auto layout and Fit view follow. */
	readonly paneItems?: ((at: Point) => readonly MenuItem[]) | undefined;
	/** Where the next card of this id goes when it arrives, instead of where the layout would put it. */
	readonly placeNext?: { readonly id: string; readonly at: Point } | null | undefined;
	/** The card the last action asked for (an add done again, Keep it): kept whole in view. */
	readonly keepShown?: { readonly id: string } | null | undefined;
	/** Whether a card that arrives was asked for here: only such a card is panned to. */
	readonly arrivedHere?: ((id: string) => boolean) | undefined;
	/** The card a first view that cannot show every card shows first: what blocks Deploy, or waits on it. */
	readonly focus?: string | null | undefined;
	/** A line was being drawn when a card went: it was let go (the cards gone, by id). */
	readonly onDrawingLost?: ((ids: readonly string[]) => void) | undefined;
	/** Everything drawn over the canvas: the summary, Add, the bar of changes, the drawer, dialogs. */
	readonly children: ReactNode;
};

/** The pannable, zoomable surface the cards sit on, with its controls. */
export function Surface(props: SurfaceProps) {
	return (
		<ReactFlowProvider>
			<Flow {...props} />
		</ReactFlowProvider>
	);
}

function Flow({
	storageKey,
	cards,
	links,
	data,
	linkState,
	readOnly,
	busy,
	selected,
	drawerId,
	onOpen,
	onClose,
	onMenu,
	onUnbind,
	drop,
	onConnect,
	onRefused,
	embedded,
	history: undoHistory,
	paneItems,
	placeNext,
	keepShown,
	arrivedHere,
	focus = null,
	onDrawingLost,
	children,
}: SurfaceProps) {
	const flow = useReactFlow();
	// A phone's canvas lays out in one column, and is kept apart from a wide screen's; crossing
	// from one to the other (a window resized, a phone turned) lays the canvas out as that one was left.
	const [narrow, setNarrow] = useState(
		() => typeof window !== "undefined" && window.innerWidth < NARROW_WIDTH,
	);
	useEffect(() => {
		const onResize = () => setNarrow(window.innerWidth < NARROW_WIDTH);
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, []);
	const duration = reducedMotion() ? 0 : 250;
	// On a phone or a touch screen a card is not dragged: a swipe that starts on one pans the canvas
	// as anywhere else, a tap opens it, and Auto layout places the cards.
	const [touch] = useState(touchFirst);
	const movable = !narrow && !touch;
	const narrowRef = useRef(narrow);
	narrowRef.current = narrow;
	const container = useRef<HTMLDivElement>(null);
	// What the person sees of the canvas now, in its units (its free area at the view now): a card
	// arriving takes a free slot in it before one out of view.
	const visibleNow = useRef<() => Area | null>(() => null);
	const placement = usePlacement({
		storageKey,
		narrow,
		cards,
		links,
		data,
		history: undoHistory,
		visible: () => visibleNow.current(),
	});
	const { nodes, setNodes, stored, persist, moveAll, record, hideLinks, setHideLinks, fitted, setFitted } =
		placement;
	// The cards are measured before the view is first set: it waits for them.
	const initialized = useNodesInitialized();
	const viewport = useViewport({
		flow,
		container,
		nodes,
		initialized,
		fitted,
		setFitted,
		selected,
		narrow,
		savedView: placement.savedView,
		persistView: placement.persistView,
		duration,
		...(arrivedHere ? { expected: arrivedHere } : {}),
		focus,
	});
	// Each press of + or − counts, even one made while the last is still animating: the next zoom
	// is taken from where the last was going, not from where the animation has got to.
	const zoomTarget = useRef<{ readonly zoom: number; readonly until: number } | null>(null);
	const zoomBy = (factor: number) => {
		viewport.byHand();
		const now = Date.now();
		const from =
			zoomTarget.current && zoomTarget.current.until > now
				? zoomTarget.current.zoom
				: flow.getZoom();
		const zoom = Math.min(ZOOM.max, Math.max(ZOOM.min, from * factor));
		zoomTarget.current = { zoom, until: now + duration + 50 };
		void flow.zoomTo(zoom, { duration });
	};
	const fit = () => viewport.fit();
	/**
	 * Auto layout and Reset: every card where the layout puts it (the same for the same cards on
	 * every screen), saved. Reset then shows the automatic view; Auto layout keeps showing everything
	 * when an automatic view did, and otherwise keeps the zoom, panning only to bring its top left in.
	 */
	const relayout = (label: string, reset: boolean) => {
		const next = autoLayout(cards, links, narrow);
		const after = { shown: next, saved: next };
		record(placement.now(), after, label);
		moveAll(after);
		viewport.relaid(reset);
		return next;
	};
	const autoArrange = () => {
		relayout("auto layout", false);
	};
	const reset = () => {
		setHideLinks(false);
		persist(relayout("reset layout", true), false);
	};
	const undoRef = useRef(undoHistory);
	undoRef.current = undoHistory;
	// Undo and redo belong to the canvas and its drawer: not to a field (whose own undo applies), a
	// dialog, or a menu, and not to a canvas only shown.
	useEffect(() => {
		if (readOnly || embedded) return;
		const onKey = (event: KeyboardEvent) => {
			const key = event.key.toLowerCase();
			if (!(event.metaKey || event.ctrlKey) || (key !== "z" && key !== "y")) return;
			const active = document.activeElement;
			if (
				typing(event) ||
				editable(active) ||
				// On the canvas or in its drawer, or on nothing in particular (after a drag, a toast's Undo).
				(active !== null && active !== document.body && !container.current?.contains(active)) ||
				active?.closest(".canvas-menu, .canvas-add-panel")
			)
				return;
			event.preventDefault();
			void keepingFocus(
				event.shiftKey || key === "y" ? undoRef.current.redo() : undoRef.current.undo(),
				container.current,
			);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [readOnly, embedded]);

	// Escape closes the open drawer wherever focus is (on the page itself after a form closed, say),
	// unless a dialog or menu is open, something nearer already took it, or it was pressed in a field
	// outside the canvas, whose own Escape applies. In the drawer and on the canvas, their own handlers
	// take it first.
	const closeRef = useRef(onClose);
	closeRef.current = onClose;
	useEffect(() => {
		if (!selected) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented || editable(event.target)) return;
			if (document.querySelector("dialog[open], .canvas-menu, .canvas-add-panel")) return;
			event.preventDefault();
			closeRef.current();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [selected]);

	// A line being drawn when a card goes (deleted elsewhere) is let go: nothing is bound to a card
	// that is not there, and the person is told (by the canvas) once.
	const storeApi = useStoreApi();
	const lettingGo = useRef(false);
	const cardIds = useRef<ReadonlySet<string> | null>(null);
	const lostRef = useRef(onDrawingLost);
	lostRef.current = onDrawingLost;
	useEffect(() => {
		const ids = new Set(cards.map((card) => card.id));
		const before = cardIds.current;
		cardIds.current = ids;
		if (!before) return;
		const went = [...before].filter((id) => !ids.has(id));
		if (!went.length || !storeApi.getState().connection.inProgress) return;
		lettingGo.current = true;
		// As if let go nowhere: React Flow ends the line the way a release away from any card does.
		document.dispatchEvent(new MouseEvent("mouseup", { clientX: -9999, clientY: -9999 }));
		lettingGo.current = false;
		lostRef.current?.(went);
	}, [cards, storeApi]);
	// A drag ends with a click on the card it moved; that click must not open it.
	const dragged = useRef(false);
	const before = useRef<Placement>({ shown: {}, saved: {} });
	const latestDrop = useRef(drop);
	latestDrop.current = drop;
	const actions = useMemo<CardActions>(
		() => ({
			open: (id) => {
				if (!dragged.current) onOpen(id);
			},
			menu: onMenu,
			unbind: onUnbind,
			drop: (from, to) => latestDrop.current(from, to),
			drawer: drawerId,
			narrow,
		}),
		[onOpen, onMenu, onUnbind, drawerId, narrow],
	);

	const { edges, lineStore } = useLineView({
		links,
		nodes,
		hideLinks,
		linkState,
		readOnly,
		busy,
		selected,
	});

	// Panning stops short of losing the cards: at most most of a screen past them (a phone's a little
	// less), so the last card always shows at the edge. Only a person's panning is held to it; the
	// canvas's own views are worked out from the cards anyway.
	const [room, setRoom] = useState<{ readonly w: number; readonly h: number; readonly zoom: number } | null>(null);
	const translateExtent = useMemo((): [[number, number], [number, number]] | undefined => {
		if (!room || nodes.length === 0) return undefined;
		const slack = narrow ? 0.6 : 0.75;
		const mx = (slack * room.w) / room.zoom;
		const my = (slack * room.h) / room.zoom;
		const xs = nodes.map((node) => node.position.x);
		const ys = nodes.map((node) => node.position.y);
		return [
			[Math.min(...xs) - mx, Math.min(...ys) - my],
			[Math.max(...xs) + CARD.width + mx, Math.max(...ys) + CARD.height + my],
		];
	}, [room, nodes, narrow]);

	// What the canvas shows, in its units, once it settles after a move or a resize: a label of a line
	// in view is kept whole inside it, turned towards the end that shows, and off what floats over the
	// canvas (the controls, the credit) and the cards' handles.
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const update = () => {
			const box = container.current?.getBoundingClientRect();
			if (!box?.width) return;
			const [x, y, zoom] = storeApi.getState().transform;
			setRoom((was) =>
				was && was.w === box.width && was.h === box.height && Math.abs(was.zoom - zoom) < 0.01
					? was
					: { w: box.width, h: box.height, zoom },
			);
			// Labels stay clear of what sits along the bottom: the credit, and on a phone the row of
			// controls and the bar of changes.
			const edge = [
				".canvas-attribution",
				...(narrowRef.current ? [".canvas-controls", ".canvas-pending-bar"] : []),
			]
				.map((selector) => container.current?.querySelector(selector)?.getBoundingClientRect())
				.filter((r): r is DOMRect => !!r && r.height > 0 && r.top > box.top + box.height / 2)
				.reduce((top, r) => Math.min(top, r.top - box.top), box.height);
			lineStore.setVisible({
					left: -x / zoom,
					top: -y / zoom,
					right: (box.width - x) / zoom,
					bottom: (edge - y) / zoom,
				});
				const inUnits = (r: DOMRect) => ({
					left: (r.left - box.left - x) / zoom,
					top: (r.top - box.top - y) / zoom,
					right: (r.right - box.left - x) / zoom,
					bottom: (r.bottom - box.top - y) / zoom,
				});
				lineStore.setObstacles(
					[
						...(container.current?.querySelectorAll(".canvas-controls, .canvas-attribution, .canvas-handle-out") ?? []),
					]
						.map((element) => element.getBoundingClientRect())
						.filter((r) => r.width > 0 && r.height > 0)
						.map(inUnits),
				);
		};
		const later = () => {
			clearTimeout(timer);
			timer = setTimeout(update, 120);
		};
		// The zoom, for what must stay a size on screen whatever it is (a line's × takes a 24 px click).
		const zoomVar = (zoom: number) => container.current?.style.setProperty("--canvas-zoom", String(zoom));
		update();
		zoomVar(storeApi.getState().transform[2]);
		const stop = storeApi.subscribe((state, before) => {
			// Cards drawn, measured or moved move their handles too: what labels keep off is measured again.
			if (state.nodes !== before.nodes) later();
			if (state.transform === before.transform) return;
			if (state.transform[2] !== before.transform[2]) zoomVar(state.transform[2]);
			later();
		});
		window.addEventListener("resize", later);
		return () => {
			stop();
			clearTimeout(timer);
			window.removeEventListener("resize", later);
		};
	}, [storeApi, lineStore]);

	// Tab reaches the cards first, then the controls on the lines: React Flow puts the lines' labels
	// (with their ×) before the cards, so they move after them, painted under the cards as before.
	useEffect(() => {
		if (!initialized) return;
		const root = container.current;
		const labels = root?.querySelector(".react-flow__edgelabel-renderer");
		const cardLayer = root?.querySelector(".react-flow__nodes");
		if (
			labels &&
			cardLayer &&
			labels.parentElement === cardLayer.parentElement &&
			labels.compareDocumentPosition(cardLayer) & Node.DOCUMENT_POSITION_FOLLOWING
		)
			cardLayer.after(labels);
	}, [initialized]);
	const focusCanvas = () => container.current?.focus({ preventScroll: true });
	// Focus never falls to the page from anything on the canvas: what has no nearer place for it (a
	// bar of changes that went with its last change, a line's × gone) gives it to the canvas.
	useFocusRescue(container, () => [container.current]);
	const [paneMenu, setPaneMenu] = useState<{
		readonly at: Point;
		readonly items: readonly MenuItem[];
	} | null>(null);
	// A card asked for at a spot (a database added from the canvas's own menu) is put there when it arrives.
	const { placeAt } = placement;
	useEffect(() => {
		if (placeNext) placeAt(placeNext.id, placeNext.at);
	}, [placeNext, placeAt]);
	visibleNow.current = () => {
		if (!fitted) return null;
		const room = measureFree(container.current, null, false);
		if (!room || room.covered) return null;
		const { x, y, zoom } = flow.getViewport();
		return {
			left: (room.free.left - x) / zoom,
			top: (room.free.top - y) / zoom,
			right: (room.free.right - x) / zoom,
			bottom: (room.free.bottom - y) / zoom,
		};
	};
	const { keepInView } = viewport;
	useEffect(() => {
		if (keepShown) return keepInView(keepShown.id);
	}, [keepShown, keepInView]);

	return (
		<CardActionsContext.Provider value={actions}>
			<LineStoreContext.Provider value={lineStore}>
			<div
				ref={container}
				className="canvas"
				tabIndex={-1}
				data-embedded={embedded || undefined}
				data-fitted={fitted || undefined}
				data-busy={busy || undefined}
				data-fixed={!movable || undefined}
				data-covered={viewport.folded || undefined}
				onKeyDown={(event) => {
					// Zoom from the keyboard while the canvas has focus: + and − zoom, 0 or 1 fits.
					if (
						!event.metaKey &&
						!event.ctrlKey &&
						!event.altKey &&
						!typing(event.nativeEvent) &&
						!(
							event.target instanceof Element &&
							event.target.closest(".canvas-drawer, .canvas-menu, .canvas-add-panel")
						)
					) {
						const zoom =
							event.key === "+" || event.key === "="
								? "in"
								: event.key === "-" || event.key === "_"
									? "out"
									: event.key === "0" || event.key === "1"
										? "fit"
										: null;
						if (zoom) {
							event.preventDefault();
							if (zoom === "in") zoomBy(ZOOM_STEP);
							else if (zoom === "out") zoomBy(1 / ZOOM_STEP);
							else fit();
							return;
						}
					}
					// Escape lets go of a line pointed at, whatever else it does.
					if (event.key === "Escape") lineStore.unpoint();
					if (
						event.key === "Escape" &&
						selected &&
						!event.defaultPrevented &&
						!(event.target instanceof Element && event.target.closest("dialog"))
					) {
						event.preventDefault();
						onClose();
					}
				}}
			>
				<ReactFlow<CardNodeType, Edge>
					nodes={nodes}
					edges={edges as Edge[]}
					nodeTypes={nodeTypes}
					edgeTypes={edgeTypes}
					onNodesChange={(changes: NodeChange<CardNodeType>[]) =>
						setNodes((current) =>
							applyNodeChanges(
								changes.filter(
									(change) => change.type === "position" || change.type === "dimensions",
								),
								current,
							),
						)
					}
					onNodeDragStart={() => {
						dragged.current = false;
						before.current = placement.now();
					}}
					onNodeDrag={() => {
						dragged.current = true;
					}}
					onNodeDragStop={(_event, _node, moved) => {
						if (dragged.current) {
							const next: Record<string, Point> = { ...positionsOf(nodes) };
							for (const node of moved) next[node.id] = node.position;
							// A card let go on top of another moves to the nearest spot clear of the rest.
							for (const node of moved) {
								const others = Object.entries(next)
									.filter(([id]) => id !== node.id)
									.map(([, point]) => point);
								next[node.id] = nearestFree(node.position, others);
							}
							// Only what was moved is saved as placed by hand.
							const keep = { ...stored.current };
							for (const node of moved) keep[node.id] = next[node.id] ?? node.position;
							const after = { shown: next, saved: keep };
							// "Undo move Shop": the step names what it moved.
							const names = moved.map((node) => node.data.view.title);
							record(
								before.current,
								after,
								`move ${names.length > 2 ? `${names.length} cards` : names.join(" and ")}`,
							);
							moveAll(after);
						}
						setTimeout(() => {
							dragged.current = false;
						}, 0);
					}}
					onMoveStart={(event) => {
						// Moved by hand (a drag, a wheel, a pinch), not by a fit: leave it where it is put.
						if (event) viewport.byHand();
					}}
					onMoveEnd={viewport.onMoveEnd}
					onEdgeMouseEnter={(_event, edge) =>
						lineStore.point({ id: edge.id, target: edge.target }, "pointer", true)
					}
					onEdgeMouseLeave={(_event, edge) =>
						lineStore.point({ id: edge.id, target: edge.target }, "pointer", false)
					}
					onPaneContextMenu={(event) => {
						event.preventDefault();
						const at = { x: event.clientX, y: event.clientY };
						const point = flow.screenToFlowPosition(at);
						setPaneMenu({
							at,
							items: [
								...(paneItems?.(point) ?? []),
								{
									key: "auto",
									label: "Auto layout",
									icon: <LayoutIcon />,
									onSelect: autoArrange,
								},
								{ key: "fit", label: "Fit view", icon: <FitIcon />, onSelect: () => fit() },
							],
						});
					}}
					onPaneClick={() => {
						lineStore.unpoint();
						focusCanvas();
						if (selected) onClose();
					}}
					nodesConnectable={!readOnly && !busy}
					nodesDraggable={movable}
					isValidConnection={(connection) =>
						latestDrop.current(connection.source, connection.target)?.ok === true
					}
					onConnect={(connection) => {
						if (lettingGo.current) return;
						const target = flow.getInternalNode(connection.target);
						const at = target
							? flow.flowToScreenPosition({
									x: target.internals.positionAbsolute.x,
									y: target.internals.positionAbsolute.y + (target.measured.height ?? 0),
								})
							: { x: 0, y: 0 };
						onConnect(connection.source, connection.target, at);
					}}
					onConnectEnd={(event, state) => {
						if (lettingGo.current || state.isValid || !state.fromNode) return;
						// Let go over a card that refused it: say why, and offer what would work.
						const point = "changedTouches" in event ? event.changedTouches[0] : event;
						if (!point) return;
						const under = document
							.elementFromPoint(point.clientX, point.clientY)
							?.closest<HTMLElement>(".react-flow__node");
						const target = under?.dataset.id;
						if (target && latestDrop.current(state.fromNode.id, target)?.ok === false)
							onRefused(state.fromNode.id, target, {
								x: point.clientX,
								y: point.clientY + 12,
							});
					}}
					connectionLineComponent={DrawingLine}
					{...(translateExtent ? { translateExtent } : {})}
					minZoom={ZOOM.min}
					maxZoom={ZOOM.max}
					panOnScroll
					zoomOnScroll={false}
					zoomOnPinch
					zoomOnDoubleClick={false}
					nodesFocusable={false}
					edgesFocusable={false}
					elementsSelectable={false}
					deleteKeyCode={null}
					selectionKeyCode={null}
					multiSelectionKeyCode={null}
					aria-label={embedded ? "Preview canvas" : "Environment canvas"}
					// Its credit is drawn below, after the controls, so Tab reaches the cards, then the controls.
					proOptions={{ hideAttribution: true }}
				>
					<Background
						variant={BackgroundVariant.Dots}
						gap={22}
						size={1.4}
						color="var(--canvas-dot)"
					/>
				</ReactFlow>
				<div className="canvas-shelf" aria-hidden="true" />
				{/* A phone's canvas keeps a band along its top for the summary and Add: a card panned up passes under it. */}
				<div className="canvas-shelf-top" aria-hidden="true" />
				<Controls
					hideLinks={hideLinks}
					onHideLinks={(hide) => {
						setHideLinks(hide);
						persist(stored.current, hide);
					}}
					onAutoLayout={autoArrange}
					onReset={reset}
					onUndo={() => void keepingFocus(undoHistory.undo(), container.current)}
					onRedo={() => void keepingFocus(undoHistory.redo(), container.current)}
					undoLabel={undoHistory.undoLabel}
					redoLabel={undoHistory.redoLabel}
					stepping={undoHistory.stepping}
					onFit={() => fit()}
					onZoom={zoomBy}
				/>
				{paneMenu && (
					<Menu
						label="Canvas"
						at={paneMenu.at}
						items={paneMenu.items}
						onClose={() => setPaneMenu(null)}
					/>
				)}
				{children}
				{/* React Flow's credit, kept visible beside an open drawer rather than under it, and last in reading order. */}
				<div className="react-flow__attribution canvas-attribution">
					<a
						href="https://reactflow.dev"
						target="_blank"
						rel="noopener noreferrer"
						aria-label="React Flow attribution"
					>
						React Flow
					</a>
				</div>
			</div>
			</LineStoreContext.Provider>
		</CardActionsContext.Provider>
	);
}
