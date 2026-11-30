import { useEffect, useMemo, useRef, useState } from "react";
import type { registry } from "~telos/browser";
import { Card, Pill } from "../../ui.tsx";
import { ChangeDiffBlock } from "./ChangeDiffBlock.tsx";
import {
	changeFieldLabel,
	computeAffectedEndpoints,
	type GitHubContext,
	githubFileUrl,
	riskMeta,
} from "./diff-utils.ts";
import "./domain-review.css";

type DomainModelResponse = Awaited<ReturnType<typeof registry.getDomainModel>>;
export type ConsoleDomainModel = NonNullable<DomainModelResponse["model"]>;
export type ConsoleDomainDiff = NonNullable<DomainModelResponse["diff"]>;

type ModelModule = ConsoleDomainModel["modules"][number];
type ModelEndpoint = ModelModule["endpoints"][number];
type ModelPort = ModelModule["ports"][number];

type GraphNode =
	| {
			readonly id: string;
			readonly kind: "endpoint";
			readonly moduleName: string;
			readonly data: ModelEndpoint;
			readonly x: number;
			readonly y: number;
			readonly w: number;
			readonly h: number;
	  }
	| {
			readonly id: string;
			readonly kind: "port";
			readonly moduleName: string;
			readonly data: ModelPort;
			readonly x: number;
			readonly y: number;
			readonly w: number;
			readonly h: number;
	  };

type GraphEdge = {
	readonly from: string;
	readonly to: string;
	readonly kind: "call" | "enqueue" | "port";
};

function statusColor(impl: string): string {
	if (impl === "ok") return "var(--ok)";
	if (impl === "unimplemented") return "var(--accent)";
	if (impl === "drifted") return "var(--warn)";
	return "var(--bad)";
}

export function DomainGraphView({
	model,
	diff,
	focusNodeId,
	focusSymbolName,
	initialSubTab = "graph",
	github,
	onViewStoryboards,
}: {
	readonly model: ConsoleDomainModel;
	readonly diff?: ConsoleDomainDiff | null;
	readonly focusNodeId?: string | null;
	readonly focusSymbolName?: string | null;
	readonly initialSubTab?: "graph" | "domain" | "matrix";
	readonly github?: GitHubContext | undefined;
	readonly onViewStoryboards?: (endpointAddress: string) => void;
}) {
	const [subTab, setSubTab] = useState<"graph" | "domain" | "matrix">(
		initialSubTab,
	);
	const [filter, setFilter] = useState<
		"all" | "command" | "query" | "background" | "uow" | "diff"
	>(diff && diff.changes.length > 0 && !focusNodeId ? "diff" : "all");
	const [query, setQuery] = useState("");
	const [showHttp, setShowHttp] = useState(true);
	const [showUow, setShowUow] = useState(true);
	const [selectedId, setSelectedId] = useState<string | null>(
		focusNodeId ?? null,
	);

	useEffect(() => {
		setSubTab(initialSubTab);
	}, [initialSubTab]);

	useEffect(() => {
		if (focusNodeId) {
			setSelectedId(focusNodeId);
			setSubTab("graph");
			setFilter("all");
		}
	}, [focusNodeId]);

	useEffect(() => {
		if (focusSymbolName && subTab === "domain") {
			const el = document.getElementById(`domain-sym-${focusSymbolName}`);
			el?.scrollIntoView({ behavior: "smooth", block: "center" });
		}
	}, [focusSymbolName, subTab]);

	const {
		allEndpoints,
		allPorts,
		edges,
		layout,
		changedTargets,
		changesByTarget,
		affected,
		blastIds,
	} = useMemo(() => {
		const eps = model.modules.flatMap((m) =>
			m.endpoints.map((ep) => ({ ...ep, moduleName: m.name })),
		);
		const ports = model.modules.flatMap((m) =>
			m.ports.map((p) => ({ ...p, moduleName: m.name })),
		);
		const edgeList: GraphEdge[] = [];
		for (const ep of eps) {
			const src = `ep:${ep.address}`;
			for (const callee of ep.observedFlows?.calls ?? []) {
				edgeList.push({ from: src, to: `ep:${callee}`, kind: "call" });
			}
			for (const enq of ep.observedFlows?.enqueues ?? []) {
				edgeList.push({ from: src, to: `ep:${enq}`, kind: "enqueue" });
			}
			for (const portName of ep.observedFlows?.ports ?? []) {
				edgeList.push({ from: src, to: `port:${portName}`, kind: "port" });
			}
		}

		const changed = new Set((diff?.changes ?? []).map((c) => c.target));
		const byTarget = new Map<string, ConsoleDomainDiff["changes"][number][]>();
		for (const c of diff?.changes ?? []) {
			const list = byTarget.get(c.target) ?? [];
			list.push(c);
			byTarget.set(c.target, list);
		}

		const aff = computeAffectedEndpoints(model, diff);
		const blast = new Set<string>();
		if (diff && diff.changes.length > 0) {
			for (const ep of eps) {
				if (
					changed.has(ep.address) ||
					aff.transitive.has(ep.address) ||
					changed.has(`module:${ep.moduleName}`)
				) {
					blast.add(`ep:${ep.address}`);
				}
			}
			for (const p of ports) {
				if (changed.has(`port:${p.name}`)) blast.add(`port:${p.name}`);
			}
			// Deterministic 1-hop expansion from seeded blast nodes (no order-dependent mutation).
			const seed = new Set(blast);
			for (const e of edgeList) {
				if (seed.has(e.from) || seed.has(e.to)) {
					blast.add(e.from);
					blast.add(e.to);
				}
			}
		}

		const modPadX = 16;
		const modPadTop = 52;
		const modPadBottom = 16;
		const nodeW = 276;
		const nodeH = 56;
		const nodeGap = 10;
		const colGap = 64;
		const startX = 28;
		const startY = 20;

		const modules: {
			readonly mod: ModelModule;
			readonly x: number;
			readonly y: number;
			readonly w: number;
			readonly h: number;
		}[] = [];
		const nodes = new Map<string, GraphNode>();
		let cursorX = startX;
		let maxBottom = 0;

		for (const mod of model.modules) {
			const modX = cursorX;
			let y = startY + modPadTop;
			const cmds = mod.endpoints.filter(
				(e) => e.mode === "command" && e.background?.mode !== "required",
			);
			const bg = mod.endpoints.filter(
				(e) => e.background?.mode === "required",
			);
			const queries = mod.endpoints.filter(
				(e) => e.mode === "query" || e.mode === "raw",
			);
			const ordered = [...cmds, ...bg, ...queries];

			for (const ep of ordered) {
				const id = `ep:${ep.address}`;
				nodes.set(id, {
					id,
					kind: "endpoint",
					moduleName: mod.name,
					data: ep,
					x: modX + modPadX,
					y,
					w: nodeW,
					h: nodeH,
				});
				y += nodeH + nodeGap;
			}
			if (mod.ports.length > 0 && ordered.length > 0) y += 6;
			for (const port of mod.ports) {
				const id = `port:${port.name}`;
				nodes.set(id, {
					id,
					kind: "port",
					moduleName: mod.name,
					data: port,
					x: modX + modPadX,
					y,
					w: nodeW,
					h: 48,
				});
				y += 48 + nodeGap;
			}
			const modW = nodeW + modPadX * 2;
			const modH = Math.max(120, y - startY - nodeGap + modPadBottom);
			modules.push({ mod, x: modX, y: startY, w: modW, h: modH });
			maxBottom = Math.max(maxBottom, startY + modH);
			cursorX += modW + colGap;
		}

		const totalW = Math.max(700, cursorX - colGap + startX + 36);
		const totalH = Math.max(400, maxBottom + 56);
		return {
			allEndpoints: eps,
			allPorts: ports,
			edges: edgeList,
			layout: { modules, nodes, totalW, totalH },
			changedTargets: changed,
			changesByTarget: byTarget,
			affected: aff,
			blastIds: blast,
		};
	}, [model, diff]);

	const [viewBox, setViewBox] = useState(() => ({
		x: 0,
		y: 0,
		w: layout.totalW,
		h: layout.totalH,
	}));
	useEffect(() => {
		setViewBox({ x: 0, y: 0, w: layout.totalW, h: layout.totalH });
	}, [layout.totalW, layout.totalH]);
	const dragRef = useRef<{
		clientX: number;
		clientY: number;
		box: typeof viewBox;
	} | null>(null);
	const svgRef = useRef<SVGSVGElement>(null);

	const boundaryByAddr = useMemo(() => {
		const map = new Map<
			string,
			ConsoleDomainModel["contractBoundaries"][number][]
		>();
		for (const w of model.contractBoundaries ?? []) {
			const list = map.get(w.address) ?? [];
			list.push(w);
			map.set(w.address, list);
		}
		return map;
	}, [model.contractBoundaries]);

	const visibleIds = useMemo(() => {
		const q = query.trim().toLowerCase();
		const visible = new Set<string>();
		for (const node of layout.nodes.values()) {
			if (q) {
				const hay =
					node.kind === "endpoint"
						? [
								node.data.address,
								node.data.description ?? "",
								node.data.inputType ?? "",
								node.data.outputType ?? "",
								...node.data.errors.map((e) => e.kind),
							]
								.join(" ")
								.toLowerCase()
						: [
								node.data.name,
								node.data.interfaceType,
								...node.data.methods.map((m) => m.signature),
							]
								.join(" ")
								.toLowerCase();
				if (!hay.includes(q)) continue;
			}
			if (filter === "diff" && !blastIds.has(node.id)) continue;
			if (filter === "command") {
				if (node.kind !== "endpoint" || node.data.mode !== "command") continue;
			} else if (filter === "query") {
				if (
					node.kind !== "endpoint" ||
					(node.data.mode !== "query" && node.data.mode !== "raw")
				)
					continue;
			} else if (filter === "background") {
				if (node.kind !== "endpoint" || !node.data.background) continue;
			} else if (filter === "uow") {
				if (
					node.kind !== "endpoint" ||
					(node.data.observedFlows?.unitOfWork?.length ?? 0) === 0
				)
					continue;
			}
			visible.add(node.id);
		}
		return visible;
	}, [layout.nodes, query, filter, blastIds]);

	const neighborIds = useMemo(() => {
		const set = new Set<string>();
		if (!selectedId) return set;
		set.add(selectedId);
		for (const e of edges) {
			if (e.from === selectedId) set.add(e.to);
			if (e.to === selectedId) set.add(e.from);
		}
		return set;
	}, [selectedId, edges]);

	const sortedDomain = useMemo(() => {
		return [...model.domain].sort((a, b) => {
			const aChanged = changedTargets.has(`domain:${a.name}`) ? 0 : 1;
			const bChanged = changedTargets.has(`domain:${b.name}`) ? 0 : 1;
			if (aChanged !== bChanged) return aChanged - bChanged;
			return a.name.localeCompare(b.name);
		});
	}, [model.domain, changedTargets]);

	const domainUsedBy = useMemo(() => {
		const map = new Map<string, Set<string>>();
		const add = (sym: string, ep: string) => {
			const s = map.get(sym) ?? new Set<string>();
			s.add(ep);
			map.set(sym, s);
		};
		for (const ep of allEndpoints) {
			for (const sym of ep.observedFlows?.domainSymbols ?? []) {
				add(sym, ep.address);
			}
			const typeHay = `${ep.inputType ?? ""} ${ep.outputType ?? ""}`;
			for (const sym of model.domain) {
				if (
					sym.kind !== "function" &&
					new RegExp(`\\b${sym.name}\\b`, "u").test(typeHay)
				) {
					add(sym.name, ep.address);
				}
			}
		}
		return map;
	}, [allEndpoints, model.domain]);

	const portUsedBy = useMemo(() => {
		const map = new Map<string, Set<string>>();
		for (const ep of allEndpoints) {
			for (const portName of ep.observedFlows?.ports ?? []) {
				const s = map.get(portName) ?? new Set<string>();
				s.add(ep.address);
				map.set(portName, s);
			}
		}
		return map;
	}, [allEndpoints]);

	const distinctChangedTargets = useMemo(
		() =>
			new Set(
				(diff?.changes ?? [])
					.filter((c) => c.layer !== "verification")
					.map((c) => c.target),
			).size,
		[diff],
	);

	// In PR diff mode, only surface newly introduced boundary warnings at the top.
	const activeBoundaries = diff
		? (diff.introducedContractBoundaries ?? [])
		: (model.contractBoundaries ?? []);
	const warnings = [
		...(model.compatibility ?? []).map(
			(w) => `[${w.severity}] ${w.address}: ${w.message}`,
		),
		...activeBoundaries.map((w) => `[contract boundary] ${w.message}`),
	];

	const zoom = (factor: number) => {
		setViewBox((cur) => {
			const cx = cur.x + cur.w / 2;
			const cy = cur.y + cur.h / 2;
			const w = Math.max(260, Math.min(layout.totalW * 2.5, cur.w * factor));
			const h = Math.max(180, Math.min(layout.totalH * 2.5, cur.h * factor));
			return { x: cx - w / 2, y: cy - h / 2, w, h };
		});
	};

	const selectedNode = selectedId ? layout.nodes.get(selectedId) : undefined;
	const selectedChanges = selectedNode
		? (changesByTarget.get(
				selectedNode.kind === "endpoint"
					? selectedNode.data.address
					: `port:${selectedNode.data.name}`,
			) ?? [])
		: [];

	return (
		<div className="domain-panel">
			<div className="domain-bar">
				<div className="domain-seg" role="tablist">
					{(
						[
							["graph", "Graph"],
							["domain", `Domain vocabulary (${model.domain.length})`],
							["matrix", "Error matrix"],
						] as const
					).map(([key, label]) => (
						<button
							key={key}
							type="button"
							className={`domain-chip${subTab === key ? " active" : ""}`}
							onClick={() => setSubTab(key)}
						>
							{label}
						</button>
					))}
				</div>
				<div className="domain-row">
					<Pill>{model.modules.length} modules</Pill>
					<Pill>{allEndpoints.length} use cases</Pill>
					{allPorts.length > 0 && (
						<Pill>
							{allPorts.length} port{allPorts.length === 1 ? "" : "s"}
						</Pill>
					)}
					{distinctChangedTargets > 0 && (
						<Pill tone="warn">
							{distinctChangedTargets} touched target
							{distinctChangedTargets === 1 ? "" : "s"}
						</Pill>
					)}
				</div>
			</div>

			{warnings.length > 0 && (
				<div className="notice">
					{warnings.map((w) => (
						<p key={w} className="small">
							{w}
						</p>
					))}
				</div>
			)}

			{subTab === "graph" && (
				<>
					<div className="domain-bar">
						<div className="domain-seg">
							{(
								[
									["all", "All"],
									["command", "Commands"],
									["query", "Queries"],
									["background", "Background"],
									["uow", "Transactional"],
									...(diff && diff.changes.length > 0
										? ([
												["diff", `Blast radius (${blastIds.size})`],
											] as const)
										: []),
								] as const
							).map(([key, label]) => (
								<button
									key={key}
									type="button"
									className={`domain-chip${filter === key ? " active" : ""}`}
									onClick={() => setFilter(key)}
								>
									{label}
								</button>
							))}
						</div>
						<div className="domain-row">
							<input
								className="domain-search"
								type="search"
								placeholder="Search use cases, types…"
								value={query}
								onChange={(e) => setQuery(e.target.value)}
							/>
							<button
								type="button"
								className={`domain-chip${showHttp ? " active" : ""}`}
								onClick={() => setShowHttp((v) => !v)}
							>
								HTTP
							</button>
							<button
								type="button"
								className={`domain-chip${showUow ? " active" : ""}`}
								onClick={() => setShowUow((v) => !v)}
							>
								Tx
							</button>
						</div>
					</div>

					<div className="domain-canvas-wrap">
						<div className="domain-canvas-controls">
							<button
								type="button"
								className="domain-chip"
								onClick={() => zoom(0.82)}
							>
								+
							</button>
							<button
								type="button"
								className="domain-chip"
								onClick={() => zoom(1.22)}
							>
								−
							</button>
							<button
								type="button"
								className="domain-chip"
								onClick={() =>
									setViewBox({
										x: 0,
										y: 0,
										w: layout.totalW,
										h: layout.totalH,
									})
								}
							>
								Fit
							</button>
						</div>
						<svg
							ref={svgRef}
							className="domain-svg"
							role="img"
							aria-label={`Domain graph for ${model.application}`}
							viewBox={`${viewBox.x} ${viewBox.y} ${viewBox.w} ${viewBox.h}`}
							onPointerDown={(ev) => {
								if ((ev.target as Element).closest?.(".domain-node")) return;
								dragRef.current = {
									clientX: ev.clientX,
									clientY: ev.clientY,
									box: viewBox,
								};
								ev.currentTarget.setPointerCapture(ev.pointerId);
							}}
							onPointerMove={(ev) => {
								const drag = dragRef.current;
								const rect = svgRef.current?.getBoundingClientRect();
								if (!drag || !rect) return;
								const dx =
									((ev.clientX - drag.clientX) / rect.width) * drag.box.w;
								const dy =
									((ev.clientY - drag.clientY) / rect.height) * drag.box.h;
								setViewBox({
									...drag.box,
									x: drag.box.x - dx,
									y: drag.box.y - dy,
								});
							}}
							onPointerUp={() => {
								dragRef.current = null;
							}}
							onClick={(ev) => {
								if (!(ev.target as Element).closest?.(".domain-node")) {
									setSelectedId(null);
								}
							}}
						>
							<defs>
								<marker
									id="console-arrow-call"
									viewBox="0 0 10 10"
									refX="9"
									refY="5"
									markerWidth="6"
									markerHeight="6"
									orient="auto-start-reverse"
								>
									<path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="var(--accent)" />
								</marker>
								<marker
									id="console-arrow-enqueue"
									viewBox="0 0 10 10"
									refX="9"
									refY="5"
									markerWidth="6"
									markerHeight="6"
									orient="auto-start-reverse"
								>
									<path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="var(--warn)" />
								</marker>
								<marker
									id="console-arrow-port"
									viewBox="0 0 10 10"
									refX="9"
									refY="5"
									markerWidth="6"
									markerHeight="6"
									orient="auto-start-reverse"
								>
									<path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="var(--ok)" />
								</marker>
							</defs>

							{layout.modules.map((m) => {
								const deps = m.mod.dependsOn.length
									? `dependsOn: ${m.mod.dependsOn.join(", ")}`
									: m.mod.observedDependencies.length
										? `calls: ${m.mod.observedDependencies.join(", ")}`
										: "self-contained";
								return (
									<g key={m.mod.name}>
										<rect
											x={m.x}
											y={m.y}
											width={m.w}
											height={m.h}
											rx={10}
											fill="var(--surface-2)"
											stroke="var(--line-2)"
											strokeWidth={1.2}
										/>
										<text
											x={m.x + 14}
											y={m.y + 22}
											fill="var(--fg)"
											fontSize={13}
											fontWeight={700}
											fontFamily="var(--mono)"
										>
											{m.mod.name}
										</text>
										<text
											x={m.x + 14}
											y={m.y + 38}
											fill="var(--muted)"
											fontSize={10.5}
										>
											{deps}
										</text>
									</g>
								);
							})}

							{edges.map((e, i) => {
								const from = layout.nodes.get(e.from);
								const to = layout.nodes.get(e.to);
								if (!from || !to) return null;
								const isRelated =
									selectedId !== null &&
									(e.from === selectedId || e.to === selectedId);
								const isDimmed =
									(!visibleIds.has(e.from) && !visibleIds.has(e.to)) ||
									(selectedId !== null && !isRelated);
								const sameMod = from.moduleName === to.moduleName;
								let d: string;
								if (sameMod) {
									const sx = from.x + from.w;
									const sy = from.y + from.h / 2;
									const tx = to.x + to.w;
									const ty = to.y + to.h / 2;
									const bulge = 26 + Math.min(40, Math.abs(ty - sy) * 0.16);
									d = `M ${sx} ${sy} C ${sx + bulge} ${sy}, ${tx + bulge} ${ty}, ${tx} ${ty}`;
								} else {
									const ltr = from.x < to.x;
									const sx = ltr ? from.x + from.w : from.x;
									const sy = from.y + from.h / 2;
									const tx = ltr ? to.x : to.x + to.w;
									const ty = to.y + to.h / 2;
									const midX = (sx + tx) / 2;
									d = `M ${sx} ${sy} C ${midX} ${sy}, ${midX} ${ty}, ${tx} ${ty}`;
								}
								const stroke =
									e.kind === "enqueue"
										? "var(--warn)"
										: e.kind === "port"
											? "var(--ok)"
											: "var(--accent)";
								const dash =
									e.kind === "enqueue"
										? "5 3"
										: e.kind === "port"
											? "2 3"
											: undefined;
								return (
									<path
										key={`${e.from}-${e.to}-${e.kind}-${i}`}
										className={`domain-edge${isDimmed ? " dimmed" : ""}`}
										d={d}
										stroke={stroke}
										strokeWidth={isRelated ? 2.4 : 1.6}
										strokeDasharray={dash}
										markerEnd={`url(#console-arrow-${e.kind})`}
									/>
								);
							})}

							{[...layout.nodes.values()].map((node) => {
								const isSelected = selectedId === node.id;
								const isVisible = visibleIds.has(node.id);
								const isDimmed =
									!isVisible ||
									(selectedId !== null &&
										!neighborIds.has(node.id) &&
										filter === "all" &&
										!query);
								const targetKey =
									node.kind === "endpoint"
										? node.data.address
										: `port:${node.data.name}`;
								const isDirect = changedTargets.has(targetKey);
								const isTransitive =
									!isDirect &&
									node.kind === "endpoint" &&
									affected.transitive.has(node.data.address);
								const isChanged = isDirect || isTransitive;
								const stroke = isSelected
									? "var(--accent)"
									: isChanged
										? "var(--warn)"
										: "var(--line-2)";

								if (node.kind === "endpoint") {
									const ep = node.data;
									const isBgOnly = ep.background?.mode === "required";
									const modeTag = isBgOnly
										? "BG"
										: ep.mode === "command"
											? "CMD"
											: ep.mode === "raw"
												? "RAW"
												: "QRY";
									const modeColor = isBgOnly ? "var(--warn)" : "var(--accent)";
									const rawSub =
										showHttp && ep.http
											? `${ep.http.method} ${ep.http.path}`
											: ep.outputType
												? `→ ${ep.outputType}`
												: "→ void";
									const uow = ep.observedFlows?.unitOfWork?.[0];
									const rightBadge =
										showUow && uow
											? `tx:${uow.repositories.join("+")}`
											: ep.errors.length > 0
												? `${ep.errors.length} err`
												: "";
									const maxSub = rightBadge
										? Math.max(14, 38 - Math.ceil(rightBadge.length * 1.05))
										: 38;
									const sub =
										rawSub.length > maxSub
											? `${rawSub.slice(0, maxSub - 1)}…`
											: rawSub;
									const hasWarn = boundaryByAddr.has(ep.address);
									return (
										<g
											key={node.id}
											className={`domain-node${isDimmed ? " dimmed" : ""}`}
											onClick={(ev) => {
												ev.stopPropagation();
												setSelectedId((cur) =>
													cur === node.id ? null : node.id,
												);
											}}
										>
											<rect
												x={node.x}
												y={node.y}
												width={node.w}
												height={node.h}
												rx={8}
												fill="var(--surface)"
												stroke={stroke}
												strokeWidth={isSelected ? 2.2 : isChanged ? 1.8 : 1.2}
												strokeDasharray={
													ep.implementation === "unimplemented" || isTransitive
														? "4 3"
														: undefined
												}
											/>
											<rect
												x={node.x + 8}
												y={node.y + 9}
												width={34}
												height={16}
												rx={4}
												fill={modeColor}
												opacity={0.16}
											/>
											<text
												x={node.x + 25}
												y={node.y + 20.5}
												textAnchor="middle"
												fill={modeColor}
												fontSize={9.5}
												fontWeight={700}
												fontFamily="var(--mono)"
											>
												{modeTag}
											</text>
											<text
												x={node.x + 48}
												y={node.y + 21}
												fill="var(--fg)"
												fontSize={12}
												fontWeight={600}
												fontFamily="var(--mono)"
											>
												{ep.name.length > 24
													? `${ep.name.slice(0, 23)}…`
													: ep.name}
											</text>
											<circle
												cx={node.x + node.w - 13}
												cy={node.y + 16}
												r={4}
												fill={statusColor(ep.implementation)}
											/>
											{hasWarn && (
												<text
													x={node.x + node.w - 28}
													y={node.y + 20}
													fill="var(--warn)"
													fontSize={11}
													fontWeight={700}
												>
													!
												</text>
											)}
											<text
												x={node.x + 10}
												y={node.y + 43}
												fill="var(--muted)"
												fontSize={10.5}
												fontFamily="var(--mono)"
											>
												{sub}
											</text>
											{rightBadge && (
												<text
													x={node.x + node.w - 10}
													y={node.y + 43}
													textAnchor="end"
													fill="var(--muted)"
													fontSize={9.5}
													fontFamily="var(--mono)"
												>
													{rightBadge.slice(0, 20)}
												</text>
											)}
										</g>
									);
								}

								const port = node.data;
								return (
									<g
										key={node.id}
										className={`domain-node${isDimmed ? " dimmed" : ""}`}
										onClick={(ev) => {
											ev.stopPropagation();
											setSelectedId((cur) =>
												cur === node.id ? null : node.id,
											);
										}}
									>
										<rect
											x={node.x}
											y={node.y}
											width={node.w}
											height={node.h}
											rx={8}
											fill="var(--surface)"
											stroke={stroke}
											strokeWidth={isSelected ? 2.2 : 1.2}
										/>
										<rect
											x={node.x + 8}
											y={node.y + 8}
											width={36}
											height={15}
											rx={4}
											fill="var(--ok)"
											opacity={0.16}
										/>
										<text
											x={node.x + 26}
											y={node.y + 19}
											textAnchor="middle"
											fill="var(--ok)"
											fontSize={9}
											fontWeight={700}
											fontFamily="var(--mono)"
										>
											PORT
										</text>
										<text
											x={node.x + 50}
											y={node.y + 20}
											fill="var(--fg)"
											fontSize={12}
											fontWeight={600}
											fontFamily="var(--mono)"
										>
											{port.name}
										</text>
										<circle
											cx={node.x + node.w - 13}
											cy={node.y + 15}
											r={4}
											fill={statusColor(port.implementation)}
										/>
										<text
											x={node.x + 10}
											y={node.y + 37}
											fill="var(--muted)"
											fontSize={10.5}
											fontFamily="var(--mono)"
										>
											{port.interfaceType} ({port.methods.length} method
											{port.methods.length === 1 ? "" : "s"})
										</text>
									</g>
								);
							})}
						</svg>
						<div className="domain-legend">
							<span className="domain-legend-item">
								<span className="domain-legend-line" />
								calls
							</span>
							<span className="domain-legend-item">
								<span className="domain-legend-line enqueue" />
								enqueues
							</span>
							<span className="domain-legend-item">
								<span className="domain-legend-line port" />
								port
							</span>
							<span className="domain-legend-item">
								<span className="dot ok" />
								implemented
							</span>
							<span className="domain-legend-item">
								<span
									style={{
										width: 12,
										height: 10,
										borderRadius: 3,
										border: "2px solid var(--warn)",
										display: "inline-block",
									}}
								/>
								edited in PR
							</span>
							<span className="domain-legend-item">
								<span
									style={{
										width: 12,
										height: 10,
										borderRadius: 3,
										border: "2px dashed var(--warn)",
										display: "inline-block",
									}}
								/>
								transitively affected
							</span>
						</div>
					</div>

					<Card>
						{!selectedNode ? (
							<div>
								<div className="domain-bar">
									<h3>Architecture overview</h3>
									<span className="small muted">
										Click any use case or port node above to inspect its
										contract, changes, and transactions
									</span>
								</div>
								<div className="domain-grid">
									<div className="domain-subcard">
										<h4>Observed flows ({edges.length})</h4>
										{edges.length > 0 ? (
											<ul className="domain-list">
												{edges.map((e, i) => (
													<li key={`${e.from}-${e.to}-${i}`} className="small">
														<button
															type="button"
															className="domain-link-btn"
															onClick={() => setSelectedId(e.from)}
														>
															{e.from.replace(/^(ep|port):/u, "")}
														</button>{" "}
														<span className="muted">
															{e.kind === "enqueue"
																? "enqueues"
																: e.kind === "port"
																	? "uses port"
																	: "calls"}
														</span>{" "}
														<button
															type="button"
															className="domain-link-btn"
															onClick={() => setSelectedId(e.to)}
														>
															{e.to.replace(/^(ep|port):/u, "")}
														</button>
													</li>
												))}
											</ul>
										) : (
											<span className="small muted">
												No cross-endpoint or port flows observed.
											</span>
										)}
									</div>
									<div className="domain-subcard">
										<h4>
											Transactional boundaries (
											{
												allEndpoints.filter(
													(ep) =>
														(ep.observedFlows?.unitOfWork?.length ?? 0) > 0,
												).length
											}
											)
										</h4>
										<ul className="domain-list">
											{allEndpoints
												.filter(
													(ep) =>
														(ep.observedFlows?.unitOfWork?.length ?? 0) > 0,
												)
												.map((ep) => {
													const u = ep.observedFlows?.unitOfWork?.[0];
													return (
														<li key={ep.address} className="small">
															<button
																type="button"
																className="domain-link-btn"
																onClick={() => setSelectedId(`ep:${ep.address}`)}
															>
																{ep.address}
															</button>{" "}
															<span className="mono muted">
																[{u?.repositories.join(", ")}]
																{u?.enqueues.length
																	? ` → ${u.enqueues.join(", ")}`
																	: ""}
															</span>
														</li>
													);
												})}
										</ul>
									</div>
								</div>
							</div>
						) : selectedNode.kind === "port" ? (
							<div>
								<div className="domain-bar">
									<h3 className="mono">
										Port: {selectedNode.data.name} (
										{selectedNode.data.interfaceType})
									</h3>
									<div className="domain-row">
										<Pill>{selectedNode.data.implementation}</Pill>
										{githubFileUrl(
											github,
											selectedNode.data.file,
											selectedNode.data.line,
										) && (
											<a
												className="domain-chip"
												href={
													githubFileUrl(
														github,
														selectedNode.data.file,
														selectedNode.data.line,
													) ?? "#"
												}
												target="_blank"
												rel="noreferrer"
												style={{ textDecoration: "none" }}
											>
												Code ↗
											</a>
										)}
									</div>
								</div>
								<p className="small muted mono" style={{ marginTop: "0.25rem" }}>
									{selectedNode.data.file}
									{selectedNode.data.line ? `:${selectedNode.data.line}` : ""}
								</p>
								{(portUsedBy.get(selectedNode.data.name)?.size ?? 0) > 0 && (
									<div className="used-by-row" style={{ marginTop: "0.4rem" }}>
										<span>Used by:</span>
										{[...(portUsedBy.get(selectedNode.data.name) ?? [])]
											.sort()
											.map((ep) => (
												<button
													key={ep}
													type="button"
													className="domain-link-btn"
													onClick={() => setSelectedId(`ep:${ep}`)}
												>
													{ep}
												</button>
											))}
									</div>
								)}
								{selectedChanges.length > 0 && (
									<div
										className="domain-subcard"
										style={{
											marginTop: "0.65rem",
											borderColor: "var(--warn)",
										}}
									>
										<h4>Changed in this PR ({selectedChanges.length})</h4>
										<div className="change-sublist">
											{selectedChanges.map((c, idx) => (
												<div
													key={`${c.field ?? idx}:${idx}`}
													className="change-item"
												>
													<div className="domain-row">
														<strong className="small">
															{changeFieldLabel(c)}
														</strong>
														<span className="small muted">— {c.summary}</span>
													</div>
													<ChangeDiffBlock change={c} />
												</div>
											))}
										</div>
									</div>
								)}
								<div className="domain-subcard" style={{ marginTop: "0.6rem" }}>
									<h4>Methods</h4>
									<pre className="domain-code">
										{selectedNode.data.methods
											.map((m) => m.signature)
											.join("\n") || "(none)"}
									</pre>
								</div>
							</div>
						) : (
							<div>
								<div className="domain-bar">
									<h3 className="mono">{selectedNode.data.address}</h3>
									<div className="domain-row">
										<Pill tone="accent">{selectedNode.data.mode}</Pill>
										{selectedNode.data.http && (
											<Pill>
												{selectedNode.data.http.method}{" "}
												{selectedNode.data.http.path}
											</Pill>
										)}
										{selectedNode.data.idempotency && (
											<Pill tone="ok">
												idempotent({selectedNode.data.idempotency.key})
											</Pill>
										)}
										{onViewStoryboards && (
											<button
												type="button"
												className="domain-chip"
												onClick={() =>
													onViewStoryboards(selectedNode.data.address)
												}
											>
												Storyboards →
											</button>
										)}
										{githubFileUrl(
											github,
											selectedNode.data.file,
											selectedNode.data.line,
										) && (
											<a
												className="domain-chip"
												href={
													githubFileUrl(
														github,
														selectedNode.data.file,
														selectedNode.data.line,
													) ?? "#"
												}
												target="_blank"
												rel="noreferrer"
												style={{ textDecoration: "none" }}
											>
												Code ↗
											</a>
										)}
									</div>
								</div>
								<p className="small muted mono" style={{ marginTop: "0.25rem" }}>
									{selectedNode.data.file}
									{selectedNode.data.line ? `:${selectedNode.data.line}` : ""}
								</p>
								{selectedNode.data.description && (
									<p style={{ marginTop: "0.45rem" }}>
										{selectedNode.data.description}
									</p>
								)}

								{(selectedChanges.length > 0 ||
									affected.transitive.has(selectedNode.data.address)) && (
									<div
										className="domain-subcard"
										style={{
											marginTop: "0.7rem",
											borderColor: "var(--warn)",
										}}
									>
										<h4>
											{selectedChanges.length > 0
												? `Changed in this PR (${selectedChanges.length})`
												: "Transitively affected in this PR"}
										</h4>
										{affected.transitive.has(selectedNode.data.address) && (
											<p
												className="small muted"
												style={{ marginBottom: "0.4rem" }}
											>
												Affected via:{" "}
												{(
													affected.reasonsByEndpoint.get(
														selectedNode.data.address,
													) ?? []
												).join(", ")}
											</p>
										)}
										{selectedChanges.length > 0 && (
											<div className="change-sublist">
												{selectedChanges.map((c, idx) => {
													const risk = riskMeta(c.risk);
													return (
														<div
															key={`${c.field ?? idx}:${idx}`}
															className="change-item"
														>
															<div className="domain-row">
																<strong className="small">
																	{changeFieldLabel(c)}
																</strong>
																<Pill tone={risk.tone}>{risk.label}</Pill>
																<span className="small muted">
																	— {c.summary}
																</span>
															</div>
															<ChangeDiffBlock change={c} />
														</div>
													);
												})}
											</div>
										)}
									</div>
								)}

								<div className="domain-grid">
									<div className="domain-subcard">
										<h4>Input</h4>
										<pre className="domain-code">
											{selectedNode.data.inputType ?? "void"}
										</pre>
										{selectedNode.data.inputSchemaSource && (
											<>
												<h4 style={{ marginTop: "0.6rem" }}>
													Validation schema
												</h4>
												<pre className="domain-code">
													{selectedNode.data.inputSchemaSource}
												</pre>
											</>
										)}
									</div>
									<div className="domain-subcard">
										<h4>Output</h4>
										<pre className="domain-code">
											{selectedNode.data.outputType ?? "void"}
										</pre>
										<h4 style={{ marginTop: "0.6rem" }}>Declared errors</h4>
										{selectedNode.data.errors.length > 0 ? (
											<div className="domain-row">
												{selectedNode.data.errors.map((err) => (
													<Pill key={err.kind} tone="bad">
														{err.kind}
														{err.status ? ` (${err.status})` : ""}
													</Pill>
												))}
											</div>
										) : (
											<span className="small muted">None declared</span>
										)}
									</div>
								</div>
							</div>
						)}
					</Card>
				</>
			)}

			{subTab === "domain" && (
				<Card>
					{sortedDomain.length === 0 ? (
						<p className="small muted">No domain symbols discovered.</p>
					) : (
						<div className="domain-panel">
							{sortedDomain.map((sym) => {
								const symChanges =
									changesByTarget.get(`domain:${sym.name}`) ?? [];
								const isFocused = focusSymbolName === sym.name;
								const usedBy = [
									...new Set([
										...(domainUsedBy.get(sym.name) ?? []),
										...symChanges.flatMap((c) => c.usedBy ?? []),
									]),
								].sort();
								return (
									<div
										key={`${sym.file}:${sym.name}`}
										id={`domain-sym-${sym.name}`}
										className="domain-subcard"
										style={
											isFocused
												? {
														borderColor: "var(--accent)",
														boxShadow: "0 0 0 2px var(--accent-soft)",
													}
												: symChanges.length > 0
													? { borderColor: "#7c6af6" }
													: undefined
										}
									>
										<div
											className="domain-bar"
											style={{ marginBottom: "0.35rem" }}
										>
											<span className="mono">
												<strong>{sym.name}</strong>{" "}
												<span className="muted">
													({sym.file}:{sym.line})
												</span>
											</span>
											<div className="domain-row">
												{symChanges.length > 0 && (
													<Pill tone="warn">Modified in PR</Pill>
												)}
												<Pill
													tone={sym.kind === "function" ? "accent" : undefined}
												>
													{sym.kind === "function" ? "pure rule" : sym.kind}
												</Pill>
											</div>
										</div>
										<pre className="domain-code">{sym.definition}</pre>
										{sym.description && (
											<p
												className="small muted"
												style={{ marginTop: "0.35rem" }}
											>
												{sym.description}
											</p>
										)}
										{usedBy.length > 0 && (
											<div
												className="used-by-row"
												style={{ marginTop: "0.4rem" }}
											>
												<span>Used by:</span>
												{usedBy.map((ep) => (
													<button
														key={ep}
														type="button"
														className="domain-link-btn"
														onClick={() => {
															setSelectedId(`ep:${ep}`);
															setSubTab("graph");
															setFilter("all");
														}}
													>
														{ep}
													</button>
												))}
											</div>
										)}
										{symChanges.map((c, idx) => (
											<div
												key={`${c.field ?? idx}:${idx}`}
												style={{ marginTop: "0.5rem" }}
											>
												<p
													className="small"
													style={{ marginBottom: "0.25rem" }}
												>
													{c.summary}
												</p>
												<ChangeDiffBlock change={c} />
											</div>
										))}
									</div>
								);
							})}
						</div>
					)}
				</Card>
			)}

			{subTab === "matrix" && (
				<Card flush>
					<table>
						<thead>
							<tr>
								<th>Use case</th>
								<th>Mode</th>
								<th>Output</th>
								<th>Declared errors</th>
								<th>Guarantees</th>
							</tr>
						</thead>
						<tbody>
							{allEndpoints.map((ep) => {
								const guards: string[] = [];
								if (ep.idempotency) guards.push(`idem:${ep.idempotency.key}`);
								if (ep.background)
									guards.push(`bg:${ep.background.mode ?? "opt"}`);
								if (ep.observedFlows?.unitOfWork?.length) {
									guards.push(
										`tx:${ep.observedFlows.unitOfWork.map((u) => u.repositories.join("+")).join(";")}`,
									);
								}
								return (
									<tr key={ep.address}>
										<td className="mono">
											{ep.address}{" "}
											{changedTargets.has(ep.address) && (
												<Pill tone="warn">changed</Pill>
											)}
										</td>
										<td>
											<Pill tone={ep.mode === "command" ? "accent" : undefined}>
												{ep.mode}
											</Pill>
										</td>
										<td className="mono">{ep.outputType ?? "void"}</td>
										<td>
											{ep.errors.length > 0 ? (
												<div className="domain-row">
													{ep.errors.map((e) => (
														<Pill key={e.kind} tone="bad">
															{e.kind}
															{e.status ? ` ${e.status}` : ""}
														</Pill>
													))}
												</div>
											) : (
												<span className="muted">—</span>
											)}
										</td>
										<td className="mono small">{guards.join(" · ") || "—"}</td>
									</tr>
								);
							})}
						</tbody>
					</table>
				</Card>
			)}
		</div>
	);
}
