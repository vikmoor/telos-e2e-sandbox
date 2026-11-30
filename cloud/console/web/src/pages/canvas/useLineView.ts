import { MarkerType } from "@xyflow/react";
import { useEffect, useMemo, useState } from "react";
import {
	type BindingEdgeType,
	type CardNodeType,
	HANDLE,
	LineStore,
	type Lit,
	type PointedLine,
} from "./CardNode.tsx";
import type { Link } from "./graph.ts";
import { spreads } from "./lines.ts";
import type { SurfaceProps } from "./Surface.tsx";

/** What points at a line now: the pointer, and focus (on its ×). */
type Pointed = {
	readonly pointer: PointedLine | null;
	readonly focus: PointedLine | null;
};
const NOTHING_POINTED: Pointed = { pointer: null, focus: null };

/**
 * The lines as the canvas draws them: fanned out where they share a card,
 * each in its state (live, waiting on the next deploy, missing, being
 * saved), and lit when pointed at or when a card at either end is open.
 */
export function useLineView({
	links,
	nodes,
	hideLinks,
	linkState,
	readOnly,
	busy,
	selected,
}: {
	readonly links: readonly Link[];
	readonly nodes: readonly CardNodeType[];
	readonly hideLinks: boolean;
	readonly linkState: SurfaceProps["linkState"];
	readonly readOnly: boolean;
	readonly busy: boolean;
	readonly selected: string | null;
}) {
	// Lines that share a card fan out from it, ordered by where they go so they do not cross each other.
	const where = useMemo(() => {
		const at = new Map(nodes.map((node) => [node.id, node.position.y]));
		return spreads(
			links.map((link) => ({
				id: link.id,
				source: link.source,
				target: link.target,
				toward: {
					source: at.get(link.target) ?? 0,
					target: at.get(link.source) ?? 0,
				},
			})),
		);
	}, [links, nodes]);
	// A line pointed at (the pointer over it or its label, or focus on its ×) stands out with its two
	// cards, and the rest fade; an open card's lines stand out. It is worked out from what points at it
	// now only: it ends when the pointer leaves and focus goes, when the line goes or reaches another
	// card (unbound, or put back), on Escape, and on a click on the empty canvas.
	const lineStore = useMemo(() => new LineStore(), []);
	const [pointed, setPointed] = useState<Pointed>(NOTHING_POINTED);
	lineStore.point = (line, how, on) =>
		setPointed((was) => {
			const next = on ? line : was[how]?.id === line.id ? null : was[how];
			return next === was[how] ? was : { ...was, [how]: next };
		});
	lineStore.unpoint = () => setPointed(NOTHING_POINTED);
	const current = (at: PointedLine | null) =>
		at && links.some((link) => link.id === at.id && link.target === at.target)
			? at
			: null;
	const pointer = current(pointed.pointer);
	const focus = current(pointed.focus);
	// What pointed at a line that went, or now reaches another card, is forgotten: it does not light
	// the line again when that is put back.
	useEffect(() => {
		if (pointer !== pointed.pointer || focus !== pointed.focus)
			setPointed({ pointer, focus });
	}, [pointer, focus, pointed]);
	const hovered = (pointer ?? focus)?.id ?? null;
	const lit = useMemo((): Lit | null => {
		const line = hovered
			? links.find((link) => link.id === hovered)
			: undefined;
		if (line)
			return {
				lines: new Set([line.id]),
				cards: new Set([line.source, line.target]),
				dim: true,
			};
		const mine = selected
			? links.filter(
					(link) => link.source === selected || link.target === selected,
				)
			: [];
		if (!mine.length) return null;
		return {
			lines: new Set(mine.map((link) => link.id)),
			cards: new Set(mine.flatMap((link) => [link.source, link.target])),
			dim: false,
		};
	}, [hovered, links, selected]);
	useEffect(() => lineStore.setLit(lit), [lineStore, lit]);
	// Every card's box, for routing lines round the cards in their way and keeping labels off them.
	useEffect(() => {
		lineStore.setCards(
			new Map(
				nodes.flatMap((node) => {
					const w = node.measured?.width;
					const h = node.measured?.height;
					if (!w || !h) return [];
					const { x, y } = node.position;
					return [
						[
							node.id,
							{ left: x, top: y, right: x + w, bottom: y + h },
						] as const,
					];
				}),
			),
		);
	}, [lineStore, nodes]);

	const edges = useMemo<BindingEdgeType[]>(
		() =>
			hideLinks
				? []
				: links.map((link) => {
						const state = linkState(link);
						return {
							id: link.id,
							source: link.source,
							sourceHandle: HANDLE.out,
							target: link.target,
							targetHandle: HANDLE.in,
							type: "binding" as const,
							selectable: false,
							focusable: false,
							markerEnd: {
								type: MarkerType.ArrowClosed,
								width: 14,
								height: 14,
								color: state.missing
									? "var(--warn)"
									: state.pending || state.saving
										? "var(--accent)"
										: "var(--canvas-edge)",
							},
							data: {
								declared: link.declared,
								explicit: link.explicit,
								pending: state.pending,
								missing: state.missing,
								saving: state.saving,
								readOnly,
								busy,
								spread: where.get(link.id) ?? { source: 0, target: 0 },
							},
						};
					}),
		[links, hideLinks, linkState, readOnly, busy, where],
	);

	return { edges, lineStore };
}
