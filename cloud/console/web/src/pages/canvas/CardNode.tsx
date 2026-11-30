import {
	BaseEdge,
	type Edge,
	EdgeLabelRenderer,
	type EdgeProps,
	Handle,
	type Node,
	type NodeProps,
	Position,
	useConnection,
} from "@xyflow/react";
import {
	createContext,
	useContext,
	useLayoutEffect,
	useSyncExternalStore,
} from "react";
import { ProviderIcon } from "../ProviderIcon.tsx";
import type { DeployProgress } from "./deployWords.ts";
import type { Card, CardView, Change } from "./graph.ts";
import { CloseIcon, DatabaseIcon, MoreIcon, StatusIcon } from "./icons.tsx";
import {
	type Box,
	type Curve,
	type Ends,
	laned,
	pathOf,
	type Point,
	placeLabels,
	rounded,
	routeCorners,
	type Side,
} from "./lines.ts";

/** Whether a line being drawn from a runtime may end on a card, and if not, why not in a few words. */
export type DropState =
	| { readonly ok: true }
	| { readonly ok: false; readonly reason: string };

/** What a card on the canvas can ask of it. Stable for the canvas's life, so cards do not redraw for it. */
export type CardActions = {
	readonly open: (id: string) => void;
	readonly menu: (id: string, at: { readonly x: number; readonly y: number }) => void;
	readonly unbind: (declared: string) => void;
	/** Whether a line from `from` may end on `to`; null when `to` takes no lines. */
	readonly drop: (from: string, to: string) => DropState | null;
	/** The drawer's element id, which an open card controls. */
	readonly drawer: string;
	/** Cards in one column (a phone's): lines leave and reach each card on its right, curving along the column. */
	readonly narrow: boolean;
};
export const CardActionsContext = createContext<CardActions | null>(null);
const useActions = () => {
	const actions = useContext(CardActionsContext);
	if (!actions) throw new Error("A canvas card outside a canvas");
	return actions;
};

export type CardData = {
	readonly card: Card;
	readonly view: CardView;
	readonly change: Change | null;
	readonly selected: boolean;
	/** The footer strip: the names a database answers, or a runtime uses. */
	readonly footer: string | null;
	/** A runtime that declares databases: drag from it to a database to bind one. */
	readonly binds: boolean;
	/** A database that can be bound to by dragging onto it. */
	readonly bindable: boolean;
	/** A deploy changing it is on its way, or failed: said in place of its own status. */
	readonly progress?: DeployProgress | null;
	/** Dimmed when highlighting a PR's infrastructure diff so unchanged resources stay quiet. */
	readonly dimmed?: boolean;
};
export type CardNodeType = Node<CardData, "card">;

/** The handles lines start and end at: a runtime's right edge, a database's left edge, and the whole of a database while a line is drawn. */
export const HANDLE = { out: "out", in: "in", drop: "drop" } as const;

/** The words a card is announced by: everything its face shows. */
export function cardLabel({
	view,
	change,
	progress,
}: Pick<CardData, "view" | "change" | "progress">) {
	const failed = progress?.stage === "failed";
	return [
		view.title,
		view.kind,
		progress && !failed ? progress.label : view.status.label,
		view.wait ? view.wait.short : null,
		failed ? "last deploy failed" : null,
		change ? `${change.badge}: ${change.says}` : null,
	]
		.filter(Boolean)
		.join(", ");
}

const noSubscribe = () => () => undefined;

/** One thing on the canvas, as a button that opens it, with a menu beside. */
export function CardNode({ id, data }: NodeProps<CardNodeType>) {
	const actions = useActions();
	const { view, change, card } = data;
	// A deploy that failed changed nothing live: the card keeps its own status and notes the failure.
	const failed = data.progress?.stage === "failed" ? data.progress : null;
	const progress = failed ? null : data.progress;
	// While a line is drawn, every card says whether it can end there.
	const from = useConnection((connection) =>
		connection.inProgress ? connection.fromNode.id : null,
	);
	const drop = from && from !== id ? actions.drop(from, id) : null;
	const lines = useContext(LineStoreContext);
	const lit = useSyncExternalStore(
		lines?.subscribe ?? noSubscribe,
		() => {
			const now = lines?.lit;
			return now?.cards.has(id) ? "lit" : now?.dim ? "dim" : undefined;
		},
	);
	const dropState = from === id ? "source" : drop ? (drop.ok ? "valid" : "refused") : from ? "none" : undefined;
	return (
		<div
			className="canvas-card"
			data-kind={card.kind}
			data-selected={data.selected || undefined}
			data-change={change?.badge}
			data-dimmed={data.dimmed && !data.selected ? true : undefined}
			data-tone={view.status.tone}
			data-drop={dropState}
			data-emphasis={lit}
			onContextMenu={(event) => {
				event.preventDefault();
				actions.menu(id, { x: event.clientX, y: event.clientY });
			}}
		>
			{(card.kind === "database" || card.kind === "name") && (
				<Handle
					id={HANDLE.in}
					type="target"
					position={actions.narrow ? Position.Right : Position.Left}
					isConnectable={false}
					className="canvas-handle canvas-handle-in"
				/>
			)}
			<button
				type="button"
				className="canvas-card-open"
				data-card-open={id}
				aria-label={cardLabel(data)}
				aria-expanded={data.selected}
				aria-controls={data.selected ? actions.drawer : undefined}
				onClick={() => actions.open(id)}
			>
				<span className="canvas-card-head">
					{card.kind === "name" ? (
						<span className="provider-icon provider-custom" aria-hidden="true">
							<DatabaseIcon size={20} />
						</span>
					) : (
						<ProviderIcon kind={view.icon} />
					)}
					<span className="canvas-card-title">
						<span className="canvas-card-name">
							<strong>{view.title}</strong>
							{change && (
								<span className="canvas-card-badge" title={change.says}>
									{change.badge}
								</span>
							)}
						</span>
						<span className="canvas-card-detail" title={view.detailTitle ?? undefined}>
							{view.url ? view.url.replace(/^https?:\/\//u, "") : view.detail}
						</span>
					</span>
				</span>
				{progress ? (
					<span className="canvas-card-status" data-progress={progress.stage}>
						<StatusIcon tone={progress.tone} working={progress.working} />
						<span>{progress.label}</span>
					</span>
				) : (
					<span className="canvas-card-status" title={view.wait?.long}>
						<StatusIcon tone={view.status.tone} working={view.working} />
						{view.wait ? (
							// Why its job has not started, in place of "Waiting to be created".
							<span className="canvas-card-wait">Waiting · {view.wait.short}</span>
						) : (
							<span>{view.status.label}</span>
						)}
						{!view.wait && <span className="canvas-card-kind">{view.kind}</span>}
					</span>
				)}
			</button>
			{progress && (
				// Outside the card's own button: the attempt, its progress and log.
				<a
					className="canvas-card-progress nodrag"
					href={progress.href}
					title={progress.detail ?? "The deploy's progress and log"}
				>
					Progress ›
				</a>
			)}

			<button
				type="button"
				className="canvas-card-more nodrag"
				aria-label={`Actions for ${view.title}`}
				aria-haspopup="menu"
				onClick={(event) => {
					const box = event.currentTarget.getBoundingClientRect();
					actions.menu(id, { x: box.left, y: box.bottom + 4 });
				}}
			>
				<MoreIcon />
			</button>
			{failed ? (
				// A quiet note in the footer's place, so the card keeps its height: what is live still runs.
				// The corner says the failure plainly; the footer's words are in the card's drawer.
				// Only "View log" is a link: the rest of the strip opens the card, like every other part of it.
				<span className="canvas-card-footer canvas-card-failed">
					Last deploy failed ·{" "}
					<a
						className="canvas-card-log nodrag"
						href={failed.href}
						title="The last deploy failed; what is live is unchanged. Its log says why."
					>
						View log ›
					</a>
				</span>
			) : (
				data.footer && <span className="canvas-card-footer">{data.footer}</span>
			)}
			{drop && !drop.ok && (
				<span className="canvas-card-refusal" role="status">
					{drop.reason}
				</span>
			)}
			{card.kind === "database" && (
				// The whole card takes a line while one is drawn, not only its edge.
				<Handle
					id={HANDLE.drop}
					type="target"
					position={actions.narrow ? Position.Right : Position.Left}
					isConnectable={data.bindable}
					isConnectableStart={false}
					className="canvas-drop"
				/>
			)}
			{card.kind === "service" && card.part.kind === "runtime" && (
				<Handle
					id={HANDLE.out}
					type="source"
					position={Position.Right}
					isConnectable={data.binds}
					className="canvas-handle canvas-handle-out"
					title={data.binds ? `Drag to a database to bind ${view.title} to it` : undefined}
					aria-hidden="true"
				>
					{data.binds && (
						<span className="canvas-handle-tip" aria-hidden="true">
							Drag to a database
						</span>
					)}
				</Handle>
			)}
		</div>
	);
}

export type BindingData = {
	readonly declared: string;
	readonly explicit: boolean;
	/** Bound in settings, not yet given to the deployed application. */
	readonly pending: boolean;
	/** Nothing here answers the name. */
	readonly missing: boolean;
	/** Being saved right now. */
	readonly saving: boolean;
	readonly readOnly: boolean;
	/** Another change is being saved: this one waits. */
	readonly busy: boolean;
	/** How far it leans from the other lines at its ends, so lines sharing a card part. */
	readonly spread: { readonly source: number; readonly target: number };
};
export type BindingEdgeType = Edge<BindingData, "binding">;

/** Which lines and cards stand out: those of a line pointed at, or of the open card. */
export type Lit = {
	readonly lines: ReadonlySet<string>;
	readonly cards: ReadonlySet<string>;
	/** Everything else fades: a line is pointed at, so it reads alone. */
	readonly dim: boolean;
};

/** What a line reports of itself: its ends, the cards at them, and its label's size. */
type Reported = Ends & {
	readonly from: string;
	readonly to: string;
	readonly size: { w: number; h: number };
};

/**
 * Every line's ends, as each line reports them once React Flow has placed
 * it, and every card's box, so each line can be routed round the cards in
 * its way and each label set clear of the cards and the others' lines and
 * labels.
 */
/** A line, by its id and the card it reaches: a line that reaches another card is another line. */
export type PointedLine = { readonly id: string; readonly target: string };

export class LineStore {
	#ends = new Map<string, Reported>();
	#cards: ReadonlyMap<string, Box> = new Map();
	#cardsKey = "";
	#listeners = new Set<() => void>();
	#version = 0;
	#placed: {
		version: number;
		curves: ReadonlyMap<string, Curve>;
		labels: ReadonlyMap<string, Point>;
	} | null = null;
	/** Lit lines and cards, and how pointing at a line says so. */
	lit: Lit | null = null;
	/** The pointer (or focus) came onto a line or its label, or left it. */
	point: (line: PointedLine, how: "pointer" | "focus", on: boolean) => void = () => undefined;
	/** Nothing points at any line now (Escape, a click on the empty canvas). */
	unpoint: () => void = () => undefined;
	subscribe = (listener: () => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};
	version = () => this.#version;
	#changed() {
		this.#version++;
		for (const listener of this.#listeners) listener();
	}
	#visible: Box | null = null;
	/** What the canvas shows, in its units: labels of lines in view are kept whole inside it. */
	setVisible(visible: Box | null) {
		const before = this.#visible;
		if (
			before === visible ||
			(before &&
				visible &&
				Math.abs(before.left - visible.left) < 1 &&
				Math.abs(before.top - visible.top) < 1 &&
				Math.abs(before.right - visible.right) < 1 &&
				Math.abs(before.bottom - visible.bottom) < 1)
		)
			return;
		this.#visible = visible;
		this.#changed();
	}
	#obstacles: readonly Box[] = [];
	#obstaclesKey = "";
	/**
	 * What floats over the canvas or stands out of a card (the controls, the credit, the handles), in
	 * the canvas's units where it is now: labels keep off it as they keep off cards.
	 */
	setObstacles(obstacles: readonly Box[]) {
		const key = JSON.stringify(obstacles.map((o) => [o.left, o.top, o.right, o.bottom].map(Math.round)));
		if (key === this.#obstaclesKey) return;
		this.#obstaclesKey = key;
		this.#obstacles = obstacles;
		this.#changed();
	}
	/** Where every card is, in the canvas's units. */
	setCards(cards: ReadonlyMap<string, Box>) {
		const key = JSON.stringify([...cards]);
		if (key === this.#cardsKey) return;
		this.#cardsKey = key;
		this.#cards = cards;
		this.#changed();
	}
	report(ends: Reported) {
		const before = this.#ends.get(ends.id);
		if (before && JSON.stringify(before) === JSON.stringify(ends)) return;
		this.#ends.set(ends.id, ends);
		this.#changed();
	}
	forget(id: string) {
		if (this.#ends.delete(id)) this.#changed();
	}
	setLit(lit: Lit | null) {
		this.lit = lit;
		this.#changed();
	}
	/** Each line's path and where its label goes, worked out once per change of any line or card. */
	#place() {
		if (this.#placed?.version === this.#version) return this.#placed;
		const cards = [...this.#cards.values()];
		// Every line routed the one way, round the cards in its way, then each in a lane of its own
		// where corridors are shared.
		const routes = new Map(
			[...this.#ends.values()].map((ends) => [
				ends.id,
				routeCorners(
					ends,
					[...this.#cards].filter(([id]) => id !== ends.from && id !== ends.to).map(([, box]) => box),
				),
			]),
		);
		const lanes = laned(routes);
		const curves = new Map(
			[...this.#ends.values()].map((ends) => [
				ends.id,
				rounded(lanes.get(ends.id) ?? routeCorners(ends, [])),
			]),
		);
		this.#placed = {
			version: this.#version,
			curves,
			labels: placeLabels(
				[...this.#ends.values()].map((ends) => ({
					id: ends.id,
					curve: curves.get(ends.id) ?? rounded(routeCorners(ends, [])),
					size: ends.size,
				})),
				[...cards, ...this.#obstacles],
				this.#visible,
			),
		};
		return this.#placed;
	}
	labels(): ReadonlyMap<string, Point> {
		return this.#place().labels;
	}
	/** The line's path, worked out from these very ends: undefined until they are in the store. */
	curve(id: string, ends?: Ends): Curve | undefined {
		const reported = this.#ends.get(id);
		if (
			ends &&
			(!reported ||
				reported.source.x !== ends.source.x ||
				reported.source.y !== ends.source.y ||
				reported.target.x !== ends.target.x ||
				reported.target.y !== ends.target.y)
		)
			return undefined;
		return this.#place().curves.get(id);
	}
}
export const LineStoreContext = createContext<LineStore | null>(null);
const useLines = () => {
	const store = useContext(LineStoreContext);
	if (!store) throw new Error("A canvas line outside a canvas");
	useSyncExternalStore(store.subscribe, store.version);
	return store;
};

const SIDE: Record<Position, Side> = {
	[Position.Left]: "left",
	[Position.Right]: "right",
	[Position.Top]: "top",
	[Position.Bottom]: "bottom",
};

/** The size a label takes, in the canvas's units: its name, and room for its × when it has one. */
const labelSize = (declared: string, unbind: boolean) => ({
	w: 18 + declared.length * 6.6 + (unbind ? 20 : 0),
	h: 22,
});

/**
 * A binding: a runtime to the database answering a name its modules
 * declare. Its label names the name, set along its own line near the card
 * that answers it; pointing at the line or its label lights it and its two
 * cards and fades the rest. A name bound to another database can be sent
 * back to its own from the label's ×, shown while the line is lit.
 */
export function BindingEdge({
	id,
	source,
	target,
	sourceX,
	sourceY,
	targetX,
	targetY,
	sourcePosition,
	targetPosition,
	markerEnd,
	data,
}: EdgeProps<BindingEdgeType>) {
	const actions = useActions();
	const store = useLines();
	const unbind = !!data?.explicit && !data.readOnly;
	const ends: Ends = {
		id,
		source: { x: sourceX, y: sourceY },
		target: { x: targetX, y: targetY },
		sourceSide: SIDE[sourcePosition],
		targetSide: SIDE[targetPosition],
		spread: data?.spread ?? { source: 0, target: 0 },
	};
	const size = labelSize(data?.declared ?? "", unbind);
	const key = JSON.stringify([ends, size]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `key` is the ends and size, by value
	useLayoutEffect(() => {
		store.report({ ...ends, from: source, to: target, size });
	}, [store, key, source, target]);
	useLayoutEffect(() => () => store.forget(id), [store, id]);
	// Until this line's own ends are in the store (its first frame), its path with nothing to go round.
	const curve = store.curve(id, ends) ?? rounded(routeCorners(ends, []));
	const at = store.labels().get(id) ?? curve[3] ?? ends.target;
	const lit = store.lit;
	const emphasis = lit?.lines.has(id) ? "lit" : lit?.dim ? "dim" : undefined;
	const state = data?.saving
		? "saving"
		: data?.missing
			? "missing"
			: data?.pending
				? "pending"
				: "live";
	const line = { id, target };
	const point = {
		onMouseEnter: () => store.point(line, "pointer", true),
		onMouseLeave: () => store.point(line, "pointer", false),
	};
	return (
		<>
			<BaseEdge
				path={pathOf(curve)}
				{...(markerEnd ? { markerEnd } : {})}
				className={`canvas-edge ${state}${emphasis ? ` ${emphasis}` : ""}`}
				interactionWidth={16}
			/>
			{data && (
				<EdgeLabelRenderer>
					<span
						className="canvas-edge-label nodrag nopan"
						data-state={state}
						data-emphasis={emphasis}
						data-source={source}
						data-target={target}
						style={{ transform: `translate(-50%, -50%) translate(${at.x}px, ${at.y}px)` }}
						{...point}
						onFocus={() => store.point(line, "focus", true)}
						onBlur={() => store.point(line, "focus", false)}
					>
						{data.declared}
						{unbind && (
							<button
								type="button"
								className="canvas-edge-unbind"
								aria-label={`Unbind ${data.declared}`}
								title={
									data.busy
										? "Wait for the change being saved"
										: `Unbind ${data.declared}: it goes back to the database of its own name`
								}
								disabled={data.busy}
								onClick={(event) => {
									actions.unbind(data.declared);
									// From the keyboard, focus goes to the runtime the line left, never the page (the ×
									// is disabled, then gone); the line stops being pointed at with it.
									if (event.detail === 0)
										document
											.querySelector<HTMLElement>(`[data-card-open="${CSS.escape(source)}"]`)
											?.focus({ preventScroll: true });
									store.point(line, "focus", false);
								}}
							>
								<CloseIcon />
							</button>
						)}
					</span>
				</EdgeLabelRenderer>
			)}
		</>
	);
}
