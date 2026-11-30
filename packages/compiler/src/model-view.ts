import type { ApplicationModel, ModelDiff } from "./domain-model.ts";

export type RenderModelHtmlOptions = {
	readonly diff?: ModelDiff;
	/** True for standalone browser files (`telos model --html`); false for embedded surfaces. */
	readonly standalone?: boolean;
};

function safeJson(value: unknown): string {
	return JSON.stringify(value)
		.replace(/</gu, "\\u003c")
		.replace(/>/gu, "\\u003e")
		.replace(/&/gu, "\\u0026")
		.replace(/\u2028/gu, "\\u2028")
		.replace(/\u2029/gu, "\\u2029");
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/gu, "&amp;")
		.replace(/</gu, "&lt;")
		.replace(/>/gu, "&gt;")
		.replace(/"/gu, "&quot;");
}

/**
 * Render a zero-dependency, self-contained interactive HTML graph & inspector
 * for an `ApplicationModel` (with optional `ModelDiff` blast-radius overlay).
 */
export function renderModelHtml(
	model: ApplicationModel,
	options: RenderModelHtmlOptions = {},
): string {
	const standalone = options.standalone === true;
	const payload = safeJson({
		model,
		diff: options.diff ?? null,
	});
	const title = escapeHtml(`Telos Model — ${model.application}`);

	const standaloneCss = standalone
		? `
:root {
	--background: #0d1117;
	--foreground: #e6edf3;
	--muted: #161b22;
	--muted-foreground: #8b949e;
	--card: #161b22;
	--card-foreground: #e6edf3;
	--secondary: #21262d;
	--secondary-foreground: #c9d1d9;
	--border: #30363d;
	--primary: #58a6ff;
	--primary-foreground: #0d1117;
	--accent: #a371f7;
	--accent-surface: rgba(163, 113, 247, 0.14);
	--success: #3fb950;
	--warning: #d29922;
	--warning-surface: rgba(210, 153, 34, 0.14);
	--destructive: #f85149;
	--destructive-surface: rgba(248, 81, 73, 0.14);
	--info: #58a6ff;
	--code-background: #0b0f14;
	--radius: 10px;
	--font-sans: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
	--font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
@media (prefers-color-scheme: light) {
	:root {
		--background: #ffffff;
		--foreground: #1f2328;
		--muted: #f6f8fa;
		--muted-foreground: #57606a;
		--card: #f6f8fa;
		--card-foreground: #1f2328;
		--secondary: #eaeef2;
		--secondary-foreground: #24292f;
		--border: #d0d7de;
		--primary: #0969da;
		--primary-foreground: #ffffff;
		--accent: #8250df;
		--accent-surface: rgba(130, 80, 223, 0.12);
		--success: #1a7f37;
		--warning: #9a6700;
		--warning-surface: rgba(154, 103, 0, 0.12);
		--destructive: #cf222e;
		--destructive-surface: rgba(207, 34, 46, 0.12);
		--info: #0969da;
		--code-background: #eff1f3;
	}
}
body {
	background: var(--background);
	color: var(--foreground);
	font-family: var(--font-sans);
	max-width: 1120px;
	margin: 0 auto;
	padding: 20px;
}
`
		: `
body {
	margin: 0;
	padding: 0;
}
`;

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>
*, *::before, *::after { box-sizing: border-box; }
${standaloneCss}
.tm-root {
	font-family: var(--font-sans);
	color: var(--foreground);
	font-size: 13px;
	line-height: 1.45;
	display: flex;
	flex-direction: column;
	gap: 12px;
}
.tm-bar {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
}
.tm-tabs, .tm-filters, .tm-actions {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 6px;
}
.tm-btn {
	appearance: none;
	border: 1px solid var(--border);
	background: var(--card);
	color: var(--foreground);
	border-radius: calc(var(--radius, 8px) - 2px);
	padding: 5px 10px;
	font-size: 12px;
	font-family: var(--font-sans);
	cursor: pointer;
	transition: border-color 120ms ease, background 120ms ease;
}
.tm-btn:hover { border-color: var(--primary); }
.tm-btn.active {
	background: var(--primary);
	color: var(--primary-foreground, #ffffff);
	border-color: var(--primary);
	font-weight: 600;
}
.tm-search {
	border: 1px solid var(--border);
	background: var(--card);
	color: var(--foreground);
	border-radius: calc(var(--radius, 8px) - 2px);
	padding: 5px 10px;
	font-size: 12px;
	font-family: var(--font-sans);
	min-width: 150px;
	flex: 1 1 160px;
	max-width: 240px;
}
.tm-search:focus { outline: 2px solid var(--ring, var(--primary)); outline-offset: 1px; }
.tm-stats {
	display: flex;
	flex-wrap: wrap;
	gap: 6px;
	align-items: center;
}
.tm-pill {
	display: inline-flex;
	align-items: center;
	gap: 5px;
	padding: 2px 8px;
	border-radius: 999px;
	font-size: 11px;
	font-weight: 500;
	border: 1px solid var(--border);
	background: var(--secondary);
	color: var(--secondary-foreground, var(--foreground));
	white-space: nowrap;
}
.tm-pill.cmd { border-color: var(--accent); background: var(--accent-surface, var(--secondary)); color: var(--foreground); }
.tm-pill.qry { border-color: var(--info, var(--primary)); color: var(--foreground); }
.tm-pill.warn { border-color: var(--warning); background: var(--warning-surface, var(--secondary)); color: var(--foreground); }
.tm-pill.err { border-color: var(--destructive); background: var(--destructive-surface, var(--secondary)); color: var(--foreground); }
.tm-pill.ok { border-color: var(--success); }
.tm-dot {
	width: 7px;
	height: 7px;
	border-radius: 50%;
	display: inline-block;
	flex-shrink: 0;
}
.tm-dot.ok { background: var(--success); }
.tm-dot.unimplemented { background: var(--info, var(--primary)); }
.tm-dot.drifted { background: var(--warning); }
.tm-dot.uncheckable { background: var(--destructive); }

.tm-box {
	background: var(--card);
	border: 1px solid var(--border);
	border-radius: var(--radius, 10px);
	padding: 16px;
}
.tm-canvas-wrap {
	position: relative;
	background: var(--card);
	border: 1px solid var(--border);
	border-radius: var(--radius, 10px);
	overflow: hidden;
	height: 500px;
	user-select: none;
}
.tm-canvas-controls {
	position: absolute;
	top: 10px;
	right: 10px;
	z-index: 3;
	display: flex;
	gap: 4px;
}
.tm-legend {
	position: absolute;
	bottom: 10px;
	left: 12px;
	z-index: 3;
	display: flex;
	flex-wrap: wrap;
	gap: 10px;
	padding: 5px 10px;
	border-radius: calc(var(--radius, 8px) - 2px);
	background: var(--muted);
	border: 1px solid var(--border);
	font-size: 11px;
	color: var(--muted-foreground, var(--foreground));
}
.tm-legend-item { display: inline-flex; align-items: center; gap: 5px; }
.tm-legend-line { width: 16px; height: 0; border-top: 2px solid var(--info, var(--primary)); display: inline-block; }
.tm-legend-line.enqueue { border-top-style: dashed; border-top-color: var(--warning); }
.tm-legend-line.port { border-top-style: dotted; border-top-color: var(--success); }

svg.tm-svg {
	width: 100%;
	height: 100%;
	display: block;
	cursor: grab;
}
svg.tm-svg:active { cursor: grabbing; }
.tm-node { cursor: pointer; }
.tm-node rect.tm-node-bg { transition: stroke 120ms ease, stroke-width 120ms ease, opacity 120ms ease; }
.tm-node:hover rect.tm-node-bg { stroke: var(--primary); stroke-width: 1.8; }
.tm-node.selected rect.tm-node-bg { stroke: var(--primary); stroke-width: 2.2; }
.tm-node.dimmed { opacity: 0.36; }
.tm-edge { fill: none; transition: opacity 120ms ease, stroke-width 120ms ease; }
.tm-edge.dimmed { opacity: 0.18; }
.tm-edge.highlighted { stroke-width: 2.5; opacity: 1; }

.tm-inspector-head {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
	margin-bottom: 10px;
}
.tm-inspector-title {
	font-size: 15px;
	font-weight: 600;
	font-family: var(--font-mono);
}
.tm-meta {
	font-size: 12px;
	color: var(--muted-foreground, var(--foreground));
	margin: 0 0 10px 0;
}
.tm-grid {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
	gap: 10px;
	margin-top: 10px;
}
.tm-subcard {
	background: var(--muted);
	border: 1px solid var(--border);
	border-radius: calc(var(--radius, 8px) - 2px);
	padding: 10px 12px;
}
.tm-subcard h4 {
	margin: 0 0 6px 0;
	font-size: 11px;
	text-transform: uppercase;
	letter-spacing: 0.04em;
	color: var(--muted-foreground, var(--foreground));
}
.tm-code {
	font-family: var(--font-mono);
	font-size: 11.5px;
	background: var(--code-background, var(--secondary));
	border: 1px solid var(--border);
	border-radius: 6px;
	padding: 6px 8px;
	overflow-x: auto;
	white-space: pre-wrap;
	word-break: break-word;
	margin: 0;
}
.tm-list {
	list-style: none;
	padding: 0;
	margin: 0;
	display: flex;
	flex-direction: column;
	gap: 5px;
}
.tm-table-wrap { overflow-x: auto; }
table.tm-table {
	width: 100%;
	border-collapse: collapse;
	font-size: 12px;
}
table.tm-table th, table.tm-table td {
	text-align: left;
	padding: 7px 8px;
	border-bottom: 1px solid var(--border);
	vertical-align: top;
}
table.tm-table th {
	font-size: 11px;
	text-transform: uppercase;
	letter-spacing: 0.04em;
	color: var(--muted-foreground, var(--foreground));
}
.tm-mono { font-family: var(--font-mono); font-size: 11.5px; }
.tm-muted { color: var(--muted-foreground, var(--foreground)); }
.tm-hidden { display: none !important; }
.tm-banner {
	display: flex;
	flex-direction: column;
	gap: 6px;
	padding: 10px 12px;
	border-radius: calc(var(--radius, 8px) - 2px);
	border: 1px solid var(--warning);
	background: var(--warning-surface, var(--muted));
	font-size: 12px;
}
.tm-link-btn {
	appearance: none;
	border: none;
	background: none;
	padding: 0;
	color: var(--primary);
	font-family: var(--font-mono);
	font-size: 12px;
	cursor: pointer;
	text-decoration: underline;
}
</style>
</head>
<body>
<div class="tm-root" id="app">
	<div class="tm-bar">
		<div class="tm-tabs" role="tablist">
			<button class="tm-btn active" data-tab="graph" type="button">Graph</button>
			<button class="tm-btn" data-tab="domain" type="button">Domain Vocabulary</button>
			<button class="tm-btn" data-tab="matrix" type="button">Error Matrix</button>
		</div>
		<div class="tm-stats" id="stats"></div>
	</div>

	<div class="tm-bar" id="graph-toolbar">
		<div class="tm-filters">
			<button class="tm-btn active" data-filter="all" type="button">All</button>
			<button class="tm-btn" data-filter="command" type="button">Commands</button>
			<button class="tm-btn" data-filter="query" type="button">Queries</button>
			<button class="tm-btn" data-filter="background" type="button">Background</button>
			<button class="tm-btn" data-filter="uow" type="button">Transactional</button>
			<button class="tm-btn tm-hidden" id="btn-blast" data-filter="diff" type="button">Diff Blast Radius</button>
		</div>
		<div class="tm-actions">
			<input class="tm-search" id="search" type="search" placeholder="Search use cases, types..." />
			<button class="tm-btn active" id="toggle-http" type="button">HTTP</button>
			<button class="tm-btn active" id="toggle-uow" type="button">Tx</button>
		</div>
	</div>

	<div id="warnings-banner" class="tm-banner tm-hidden"></div>

	<div id="panel-graph">
		<div class="tm-canvas-wrap" id="canvas-wrap">
			<div class="tm-canvas-controls">
				<button class="tm-btn" id="zoom-in" type="button" title="Zoom in">+</button>
				<button class="tm-btn" id="zoom-out" type="button" title="Zoom out">&minus;</button>
				<button class="tm-btn" id="zoom-fit" type="button" title="Fit graph">Fit</button>
			</div>
			<svg class="tm-svg" id="graph-svg" xmlns="http://www.w3.org/2000/svg"></svg>
			<div class="tm-legend">
				<span class="tm-legend-item"><span class="tm-legend-line"></span>calls</span>
				<span class="tm-legend-item"><span class="tm-legend-line enqueue"></span>enqueues</span>
				<span class="tm-legend-item"><span class="tm-legend-line port"></span>port</span>
				<span class="tm-legend-item"><span class="tm-dot ok"></span>ok</span>
				<span class="tm-legend-item"><span class="tm-dot unimplemented"></span>stub</span>
				<span class="tm-legend-item"><span class="tm-dot drifted"></span>drifted</span>
			</div>
		</div>
		<div class="tm-box" id="inspector" style="margin-top: 12px;"></div>
	</div>

	<div id="panel-domain" class="tm-box tm-hidden"></div>
	<div id="panel-matrix" class="tm-box tm-hidden"></div>
</div>

<script>
const DATA = ${payload};
const MODEL = DATA.model;
const DIFF = DATA.diff;

const state = {
	tab: "graph",
	filter: "all",
	query: "",
	showHttp: true,
	showUow: true,
	selectedId: null,
	viewBox: { x: 0, y: 0, w: 720, h: 440 },
	baseViewBox: { x: 0, y: 0, w: 720, h: 440 },
};

const esc = (s) =>
	String(s ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");

const allEndpoints = MODEL.modules.flatMap((m) =>
	m.endpoints.map((ep) => ({ ...ep, moduleName: m.name })),
);
const allPorts = MODEL.modules.flatMap((m) =>
	m.ports.map((p) => ({ ...p, moduleName: m.name })),
);

const changedTargets = new Set((DIFF?.changes ?? []).map((c) => c.target));
const boundaryWarningByAddr = new Map();
for (const w of MODEL.contractBoundaries ?? []) {
	const list = boundaryWarningByAddr.get(w.address) ?? [];
	list.push(w);
	boundaryWarningByAddr.set(w.address, list);
}

// Compute edges across endpoints and ports.
const edges = [];
for (const ep of allEndpoints) {
	const srcId = "ep:" + ep.address;
	for (const callee of ep.observedFlows?.calls ?? []) {
		edges.push({ from: srcId, to: "ep:" + callee, kind: "call" });
	}
	for (const enq of ep.observedFlows?.enqueues ?? []) {
		edges.push({ from: srcId, to: "ep:" + enq, kind: "enqueue" });
	}
	for (const portName of ep.observedFlows?.ports ?? []) {
		edges.push({ from: srcId, to: "port:" + portName, kind: "port" });
	}
}

// Compute 1-hop diff blast radius.
const blastIds = new Set();
if (DIFF && DIFF.changes.length > 0) {
	for (const ep of allEndpoints) {
		if (changedTargets.has(ep.address) || changedTargets.has("module:" + ep.moduleName)) {
			blastIds.add("ep:" + ep.address);
		}
	}
	for (const p of allPorts) {
		if (changedTargets.has("port:" + p.name)) blastIds.add("port:" + p.name);
	}
	for (const e of [...edges]) {
		if (blastIds.has(e.from) || blastIds.has(e.to)) {
			blastIds.add(e.from);
			blastIds.add(e.to);
		}
	}
	document.getElementById("btn-blast").classList.remove("tm-hidden");
}

// Default to full-graph overview so all module boundaries and edges are immediately legible.
state.selectedId = null;

// Stats bar
function renderStats() {
	const statsEl = document.getElementById("stats");
	const stubs = allEndpoints.filter((e) => e.implementation === "unimplemented").length;
	const drifted = allEndpoints.filter(
		(e) => e.implementation === "drifted" || e.implementation === "uncheckable",
	).length;
	const pills = [
		'<span class="tm-pill">' + esc(MODEL.application) + "</span>",
		'<span class="tm-pill">' + MODEL.modules.length + " module" + (MODEL.modules.length === 1 ? "" : "s") + "</span>",
		'<span class="tm-pill">' + allEndpoints.length + " use case" + (allEndpoints.length === 1 ? "" : "s") + "</span>",
		'<span class="tm-pill">' + allPorts.length + " port" + (allPorts.length === 1 ? "" : "s") + "</span>",
		'<span class="tm-pill">' + MODEL.domain.length + " domain symbol" + (MODEL.domain.length === 1 ? "" : "s") + "</span>",
	];
	if (stubs > 0) pills.push('<span class="tm-pill qry">' + stubs + " unimplemented</span>");
	if (drifted > 0) pills.push('<span class="tm-pill warn">' + drifted + " needs impl</span>");
	statsEl.innerHTML = pills.join("");

	const banner = document.getElementById("warnings-banner");
	const warnings = [
		...(MODEL.compatibility ?? []).map((w) => "[" + w.severity + "] " + w.address + ": " + w.message),
		...(MODEL.contractBoundaries ?? []).map((w) => "[contract boundary] " + w.message),
	];
	if (warnings.length > 0) {
		banner.classList.remove("tm-hidden");
		banner.innerHTML = warnings.map((w) => "<div>" + esc(w) + "</div>").join("");
	} else {
		banner.classList.add("tm-hidden");
	}
}

// Layout calculation: module columns side-by-side (or wrapped neatly).
function computeLayout() {
	const modPadX = 16;
	const modPadTop = 52;
	const modPadBottom = 16;
	const nodeW = 276;
	const nodeH = 56;
	const nodeGap = 10;
	const colGap = 64;
	const startX = 28;
	const startY = 20;

	const modules = [];
	const nodes = new Map();
	let cursorX = startX;
	let maxBottom = 0;

	for (const mod of MODEL.modules) {
		const modX = cursorX;
		let y = startY + modPadTop;
		const cmds = mod.endpoints.filter((e) => e.mode === "command" && e.background?.mode !== "required");
		const bg = mod.endpoints.filter((e) => e.background?.mode === "required");
		const queries = mod.endpoints.filter((e) => e.mode === "query" || e.mode === "raw");
		const ordered = [...cmds, ...bg, ...queries];

		for (const ep of ordered) {
			const id = "ep:" + ep.address;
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
			const id = "port:" + port.name;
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
	return { modules, nodes, totalW, totalH };
}

const layout = computeLayout();
state.baseViewBox = { x: 0, y: 0, w: layout.totalW, h: layout.totalH };
state.viewBox = { ...state.baseViewBox };

function matchesFilter(node) {
	const q = state.query.trim().toLowerCase();
	if (q) {
		const hay =
			node.kind === "endpoint"
				? [
						node.data.address,
						node.data.description ?? "",
						node.data.inputType ?? "",
						node.data.outputType ?? "",
						...(node.data.errors ?? []).map((e) => e.kind),
					]
						.join(" ")
						.toLowerCase()
				: [node.data.name, node.data.interfaceType, ...(node.data.methods ?? []).map((m) => m.signature)]
						.join(" ")
						.toLowerCase();
		if (!hay.includes(q)) return false;
	}
	if (state.filter === "all") return true;
	if (state.filter === "diff") return blastIds.has(node.id);
	if (node.kind === "port") return state.filter === "background";
	if (state.filter === "command") return node.data.mode === "command";
	if (state.filter === "query") return node.data.mode === "query" || node.data.mode === "raw";
	if (state.filter === "background") return Boolean(node.data.background);
	if (state.filter === "uow") return (node.data.observedFlows?.unitOfWork?.length ?? 0) > 0;
	return true;
}

function statusColor(impl) {
	if (impl === "ok") return "var(--success)";
	if (impl === "unimplemented") return "var(--info, var(--primary))";
	if (impl === "drifted") return "var(--warning)";
	return "var(--destructive)";
}

function renderGraph() {
	const svg = document.getElementById("graph-svg");
	const { x, y, w, h } = state.viewBox;
	svg.setAttribute("viewBox", x + " " + y + " " + w + " " + h);

	const visibleIds = new Set();
	for (const node of layout.nodes.values()) {
		if (matchesFilter(node)) visibleIds.add(node.id);
	}
	const neighborIds = new Set();
	if (state.selectedId) {
		neighborIds.add(state.selectedId);
		for (const e of edges) {
			if (e.from === state.selectedId) neighborIds.add(e.to);
			if (e.to === state.selectedId) neighborIds.add(e.from);
		}
	}

	const parts = [];
	parts.push(
		'<defs>' +
			'<marker id="arrow-call" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="var(--info, var(--primary))"/></marker>' +
			'<marker id="arrow-enqueue" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="var(--warning)"/></marker>' +
			'<marker id="arrow-port" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="var(--success)"/></marker>' +
			"</defs>",
	);

	// Module containers
	for (const m of layout.modules) {
		const deps = m.mod.dependsOn.length
			? "dependsOn: " + m.mod.dependsOn.join(", ")
			: m.mod.observedDependencies.length
				? "calls: " + m.mod.observedDependencies.join(", ")
				: "self-contained";
		parts.push(
			'<g class="tm-module" data-mod="' + esc(m.mod.name) + '">' +
				'<rect x="' + m.x + '" y="' + m.y + '" width="' + m.w + '" height="' + m.h + '" rx="10" fill="var(--muted)" stroke="var(--border)" stroke-width="1.2" />' +
				'<text x="' + (m.x + 14) + '" y="' + (m.y + 22) + '" fill="var(--foreground)" font-size="13" font-weight="700" font-family="var(--font-mono)">' + esc(m.mod.name) + "</text>" +
				'<text x="' + (m.x + 14) + '" y="' + (m.y + 38) + '" fill="var(--muted-foreground, var(--foreground))" font-size="10.5">' + esc(deps) + "</text>" +
				"</g>",
		);
	}

	// Edges
	for (const e of edges) {
		const from = layout.nodes.get(e.from);
		const to = layout.nodes.get(e.to);
		if (!from || !to) continue;
		const isRelated = state.selectedId && (e.from === state.selectedId || e.to === state.selectedId);
		const isDimmed =
			(!visibleIds.has(e.from) && !visibleIds.has(e.to)) ||
			(state.selectedId && !isRelated);
		const sameMod = from.moduleName === to.moduleName;
		let d;
		if (sameMod) {
			const sx = from.x + from.w;
			const sy = from.y + from.h / 2;
			const tx = to.x + to.w;
			const ty = to.y + to.h / 2;
			const bulge = 26 + Math.min(40, Math.abs(ty - sy) * 0.16);
			d = "M " + sx + " " + sy + " C " + (sx + bulge) + " " + sy + ", " + (tx + bulge) + " " + ty + ", " + tx + " " + ty;
		} else {
			const leftToRight = from.x < to.x;
			const sx = leftToRight ? from.x + from.w : from.x;
			const sy = from.y + from.h / 2;
			const tx = leftToRight ? to.x : to.x + to.w;
			const ty = to.y + to.h / 2;
			const midX = (sx + tx) / 2;
			d = "M " + sx + " " + sy + " C " + midX + " " + sy + ", " + midX + " " + ty + ", " + tx + " " + ty;
		}
		const stroke =
			e.kind === "enqueue"
				? "var(--warning)"
				: e.kind === "port"
					? "var(--success)"
					: "var(--info, var(--primary))";
		const dash =
			e.kind === "enqueue" ? ' stroke-dasharray="5 3"' : e.kind === "port" ? ' stroke-dasharray="2 3"' : "";
		const cls = "tm-edge" + (isDimmed ? " dimmed" : "") + (isRelated ? " highlighted" : "");
		parts.push(
			'<path class="' + cls + '" d="' + d + '" stroke="' + stroke + '" stroke-width="1.6"' + dash + ' marker-end="url(#arrow-' + e.kind + ')" />',
		);
	}

	// Nodes
	for (const node of layout.nodes.values()) {
		const isSelected = state.selectedId === node.id;
		const isVisible = visibleIds.has(node.id);
		const isDimmed = !isVisible || (state.selectedId && !neighborIds.has(node.id) && state.filter === "all" && !state.query);
		const cls = "tm-node" + (isSelected ? " selected" : "") + (isDimmed ? " dimmed" : "");
		const isStub = node.data.implementation === "unimplemented";
		const strokeDash = isStub ? ' stroke-dasharray="4 3"' : "";
		const diffHighlight = changedTargets.has(
			node.kind === "endpoint" ? node.data.address : "port:" + node.data.name,
		);
		const borderStroke = isSelected
			? "var(--primary)"
			: diffHighlight
				? "var(--warning)"
				: "var(--border)";

		if (node.kind === "endpoint") {
			const ep = node.data;
			const isBgOnly = ep.background?.mode === "required";
			const modeTag = isBgOnly ? "BG" : ep.mode === "command" ? "CMD" : ep.mode === "raw" ? "RAW" : "QRY";
			const modeColor =
				isBgOnly
					? "var(--warning)"
					: ep.mode === "command"
						? "var(--accent)"
						: "var(--info, var(--primary))";
			const rawSub =
				state.showHttp && ep.http
					? ep.http.method + " " + ep.http.path
					: ep.outputType
						? "→ " + ep.outputType
						: "→ void";
			const uow = ep.observedFlows?.unitOfWork?.[0];
			const rightBadge =
				state.showUow && uow
					? "tx:" + uow.repositories.join("+")
					: ep.background && !isBgOnly
						? "async-ok"
						: ep.errors.length > 0
							? ep.errors.length + " err"
							: "";
			const maxSubChars = rightBadge ? Math.max(14, 38 - Math.ceil(rightBadge.length * 1.05)) : 38;
			const sub = rawSub.length > maxSubChars ? rawSub.slice(0, maxSubChars - 1) + "…" : rawSub;
			const nameText = ep.name.length > 24 ? ep.name.slice(0, 23) + "…" : ep.name;
			const hasBoundaryWarn = boundaryWarningByAddr.has(ep.address);

			parts.push(
				'<g class="' + cls + '" data-id="' + esc(node.id) + '">' +
					'<rect class="tm-node-bg" x="' + node.x + '" y="' + node.y + '" width="' + node.w + '" height="' + node.h + '" rx="8" fill="var(--card)" stroke="' + borderStroke + '" stroke-width="' + (diffHighlight ? "1.8" : "1.2") + '"' + strokeDash + " />" +
					'<rect x="' + (node.x + 8) + '" y="' + (node.y + 9) + '" width="34" height="16" rx="4" fill="' + modeColor + '" opacity="0.2" />' +
					'<text x="' + (node.x + 25) + '" y="' + (node.y + 20.5) + '" text-anchor="middle" fill="' + modeColor + '" font-size="9.5" font-weight="700" font-family="var(--font-mono)">' + modeTag + "</text>" +
					'<text x="' + (node.x + 48) + '" y="' + (node.y + 21) + '" fill="var(--foreground)" font-size="12" font-weight="600" font-family="var(--font-mono)">' + esc(nameText) + "</text>" +
					'<circle cx="' + (node.x + node.w - 13) + '" cy="' + (node.y + 16) + '" r="4" fill="' + statusColor(ep.implementation) + '" />' +
					(hasBoundaryWarn ? '<text x="' + (node.x + node.w - 28) + '" y="' + (node.y + 20) + '" fill="var(--warning)" font-size="11" font-weight="700">!</text>' : "") +
					'<text x="' + (node.x + 10) + '" y="' + (node.y + 43) + '" fill="var(--muted-foreground, var(--foreground))" font-size="10.5" font-family="var(--font-mono)">' + esc(sub) + "</text>" +
					(rightBadge
						? '<text x="' + (node.x + node.w - 10) + '" y="' + (node.y + 43) + '" text-anchor="end" fill="var(--muted-foreground, var(--foreground))" font-size="9.5" font-family="var(--font-mono)">' + esc(rightBadge.slice(0, 20)) + "</text>"
						: "") +
					"</g>",
			);
		} else {
			const port = node.data;
			parts.push(
				'<g class="' + cls + '" data-id="' + esc(node.id) + '">' +
					'<rect class="tm-node-bg" x="' + node.x + '" y="' + node.y + '" width="' + node.w + '" height="' + node.h + '" rx="8" fill="var(--secondary)" stroke="' + borderStroke + '" stroke-width="1.2"' + strokeDash + " />" +
					'<rect x="' + (node.x + 8) + '" y="' + (node.y + 8) + '" width="36" height="15" rx="4" fill="var(--success)" opacity="0.2" />' +
					'<text x="' + (node.x + 26) + '" y="' + (node.y + 19) + '" text-anchor="middle" fill="var(--success)" font-size="9" font-weight="700" font-family="var(--font-mono)">PORT</text>' +
					'<text x="' + (node.x + 50) + '" y="' + (node.y + 20) + '" fill="var(--foreground)" font-size="12" font-weight="600" font-family="var(--font-mono)">' + esc(port.name) + "</text>" +
					'<circle cx="' + (node.x + node.w - 13) + '" cy="' + (node.y + 15) + '" r="4" fill="' + statusColor(port.implementation) + '" />' +
					'<text x="' + (node.x + 10) + '" y="' + (node.y + 36) + '" fill="var(--muted-foreground, var(--foreground))" font-size="10.5" font-family="var(--font-mono)">' + esc(port.interfaceType) + " (" + port.methods.length + " method" + (port.methods.length === 1 ? "" : "s") + ")</text>" +
					"</g>",
			);
		}
	}

	svg.innerHTML = parts.join("");
	for (const el of svg.querySelectorAll(".tm-node")) {
		el.addEventListener("click", (ev) => {
			ev.stopPropagation();
			const id = el.getAttribute("data-id");
			state.selectedId = state.selectedId === id ? null : id;
			renderGraph();
			renderInspector();
		});
	}
}

function renderInspector() {
	const box = document.getElementById("inspector");
	const bindJumps = () => {
		for (const btn of box.querySelectorAll("[data-jump]")) {
			btn.addEventListener("click", () => {
				const target = btn.getAttribute("data-jump");
				if (layout.nodes.has(target)) {
					state.selectedId = target;
					renderGraph();
					renderInspector();
				}
			});
		}
	};
	if (!state.selectedId) {
		const txEps = allEndpoints.filter((ep) => (ep.observedFlows?.unitOfWork?.length ?? 0) > 0);
		const flowRows = edges.map((e) => {
			const fromLabel = e.from.replace(/^(ep|port):/, "");
			const toLabel = e.to.replace(/^(ep|port):/, "");
			const verb = e.kind === "enqueue" ? "enqueues" : e.kind === "port" ? "uses port" : "calls";
			return (
				'<li><button class="tm-link-btn" data-jump="' + esc(e.from) + '">' + esc(fromLabel) + "</button> " +
				'<span class="tm-muted">' + verb + "</span> " +
				'<button class="tm-link-btn" data-jump="' + esc(e.to) + '">' + esc(toLabel) + "</button></li>"
			);
		});
		const txRows = txEps.map((ep) => {
			const u = ep.observedFlows.unitOfWork[0];
			return (
				'<li><button class="tm-link-btn" data-jump="ep:' + esc(ep.address) + '">' + esc(ep.address) + "</button> " +
				'<span class="tm-muted tm-mono">[' + esc(u.repositories.join(", ")) + "]" +
				(u.enqueues.length ? " → " + esc(u.enqueues.join(", ")) : "") + "</span></li>"
			);
		});
		box.innerHTML =
			'<div class="tm-inspector-head">' +
				'<span class="tm-inspector-title">Architecture Overview</span>' +
				'<span class="tm-muted" style="font-size:12px;">Click any node above to inspect its contract, schema, errors &amp; specs</span>' +
			"</div>" +
			'<div class="tm-grid">' +
				'<div class="tm-subcard"><h4>Observed Flows (' + flowRows.length + ')</h4>' +
					(flowRows.length ? '<ul class="tm-list">' + flowRows.join("") + "</ul>" : '<span class="tm-muted">No cross-endpoint or port flows observed</span>') +
				"</div>" +
				'<div class="tm-subcard"><h4>Transactional Boundaries (' + txRows.length + ')</h4>' +
					(txRows.length ? '<ul class="tm-list">' + txRows.join("") + "</ul>" : '<span class="tm-muted">No unitOfWork spans observed</span>') +
				"</div>" +
			"</div>";
		bindJumps();
		return;
	}
	const node = layout.nodes.get(state.selectedId);
	if (!node) return;

	if (node.kind === "port") {
		const p = node.data;
		box.innerHTML =
			'<div class="tm-inspector-head">' +
				'<span class="tm-inspector-title">Port: ' + esc(p.name) + " (" + esc(p.interfaceType) + ")</span>" +
				'<span class="tm-pill"><span class="tm-dot ' + esc(p.implementation) + '"></span>' + esc(p.implementation) + "</span>" +
			"</div>" +
			'<p class="tm-meta tm-mono">' + esc(p.file) + (p.line ? ":" + p.line : "") + "</p>" +
			(p.description ? "<p>" + esc(p.description) + "</p>" : "") +
			'<div class="tm-subcard"><h4>Methods</h4><pre class="tm-code">' +
				esc(p.methods.map((m) => m.signature).join("\\n") || "(none)") +
			"</pre></div>";
		return;
	}

	const ep = node.data;
	const badges = [
		'<span class="tm-pill ' + (ep.mode === "command" ? "cmd" : "qry") + '">' + esc(ep.mode) + "</span>",
		'<span class="tm-pill"><span class="tm-dot ' + esc(ep.implementation) + '"></span>' + esc(ep.implementation) + "</span>",
	];
	if (ep.http) badges.push('<span class="tm-pill tm-mono">' + esc(ep.http.method + " " + ep.http.path) + "</span>");
	else if (ep.httpPending) badges.push('<span class="tm-pill warn">HTTP pending</span>');
	if (ep.background) {
		badges.push('<span class="tm-pill warn">background(' + esc(ep.background.mode ?? "enabled") + (ep.background.maxAttempts ? ", max=" + ep.background.maxAttempts : "") + ")</span>");
	}
	if (ep.idempotency) {
		badges.push('<span class="tm-pill ok">idempotent(key=' + esc(ep.idempotency.key) + ")</span>");
	}

	const flowItems = [];
	for (const c of ep.observedFlows?.calls ?? []) {
		flowItems.push('<li>calls <button class="tm-link-btn" data-jump="ep:' + esc(c) + '">' + esc(c) + "</button></li>");
	}
	for (const e of ep.observedFlows?.enqueues ?? []) {
		flowItems.push('<li>enqueues <button class="tm-link-btn" data-jump="ep:' + esc(e) + '">' + esc(e) + "</button></li>");
	}
	for (const p of ep.observedFlows?.ports ?? []) {
		flowItems.push('<li>port <button class="tm-link-btn" data-jump="port:' + esc(p) + '">' + esc(p) + "</button></li>");
	}
	for (const u of ep.observedFlows?.unitOfWork ?? []) {
		flowItems.push(
			'<li><span class="tm-mono">unitOfWork(' + esc(u.database) + ")</span>: repos=[" +
				esc(u.repositories.join(", ")) + "]" +
				(u.enqueues.length ? ", outbox=[" + esc(u.enqueues.join(", ")) + "]" : "") +
				"</li>",
		);
	}

	const linkedSpecs = [];
	for (const spec of MODEL.behaviorTests ?? []) {
		for (const c of spec.cases) {
			if (c.endpoints.includes(ep.address)) {
				linkedSpecs.push('<li><span class="tm-mono">' + esc(spec.file) + ":" + c.line + '</span> — "' + esc(c.name) + '"</li>');
			}
		}
	}

	const errorsHtml =
		ep.errors.length > 0
			? '<div style="display:flex;flex-wrap:wrap;gap:6px;">' +
				ep.errors
					.map((e) => '<span class="tm-pill err tm-mono">' + esc(e.kind) + (e.status ? " (" + e.status + ")" : "") + "</span>")
					.join("") +
				"</div>"
			: '<span class="tm-muted">None declared</span>';

	const boundaryWarns = boundaryWarningByAddr.get(ep.address) ?? [];

	box.innerHTML =
		'<div class="tm-inspector-head">' +
			'<span class="tm-inspector-title">' + esc(ep.address) + "</span>" +
			'<div class="tm-stats">' + badges.join("") + "</div>" +
		"</div>" +
		'<p class="tm-meta tm-mono">' + esc(ep.file) + (ep.line ? ":" + ep.line : "") + "</p>" +
		(ep.description ? '<p style="margin:0 0 10px 0;">' + esc(ep.description) + "</p>" : "") +
		(boundaryWarns.length
			? '<div class="tm-banner" style="margin-bottom:10px;">' + boundaryWarns.map((w) => "<div>" + esc(w.message) + "</div>").join("") + "</div>"
			: "") +
		'<div class="tm-grid">' +
			'<div class="tm-subcard"><h4>Input</h4><pre class="tm-code">' + esc(ep.inputType ?? "void") + "</pre>" +
				(ep.inputSchemaSource ? '<h4 style="margin-top:8px;">Validation Schema</h4><pre class="tm-code">' + esc(ep.inputSchemaSource) + "</pre>" : "") +
			"</div>" +
			'<div class="tm-subcard"><h4>Output</h4><pre class="tm-code">' + esc(ep.outputType ?? "void") + '</pre><h4 style="margin-top:8px;">Declared Errors</h4>' + errorsHtml + "</div>" +
		"</div>" +
		(flowItems.length || linkedSpecs.length
			? '<div class="tm-grid">' +
				(flowItems.length ? '<div class="tm-subcard"><h4>Observed Flows &amp; Transactions</h4><ul class="tm-list">' + flowItems.join("") + "</ul></div>" : "") +
				(linkedSpecs.length ? '<div class="tm-subcard"><h4>Behavioral Specs</h4><ul class="tm-list">' + linkedSpecs.join("") + "</ul></div>" : "") +
				"</div>"
			: "");

	for (const btn of box.querySelectorAll("[data-jump]")) {
		btn.addEventListener("click", () => {
			const target = btn.getAttribute("data-jump");
			if (layout.nodes.has(target)) {
				state.selectedId = target;
				renderGraph();
				renderInspector();
			}
		});
	}
}

function renderDomainTab() {
	const panel = document.getElementById("panel-domain");
	const byFile = new Map();
	for (const sym of MODEL.domain) {
		const list = byFile.get(sym.file) ?? [];
		list.push(sym);
		byFile.set(sym.file, list);
	}
	const badFiles = new Set((MODEL.contractBoundaries ?? []).map((w) => w.definedIn));
	const sections = [];
	for (const [file, syms] of byFile) {
		const warnBadge = badFiles.has(file) ? ' <span class="tm-pill warn">persistence-owned contract type</span>' : "";
		sections.push(
			'<div style="margin-bottom:14px;">' +
				'<div class="tm-mono" style="font-weight:600;margin-bottom:6px;">' + esc(file) + warnBadge + "</div>" +
				'<ul class="tm-list">' +
				syms
					.map(
						(s) =>
							'<li class="tm-subcard">' +
								'<div style="display:flex;justify-content:space-between;gap:8px;align-items:center;margin-bottom:4px;">' +
									'<span class="tm-pill ' + (s.kind === "function" ? "cmd" : "qry") + '">' + esc(s.kind) + "</span>" +
									(s.bodyHash ? '<span class="tm-pill tm-mono">rule #' + esc(s.bodyHash) + "</span>" : "") +
								"</div>" +
								'<pre class="tm-code">' + esc(s.definition) + "</pre>" +
								(s.description ? '<div class="tm-muted" style="margin-top:5px;">' + esc(s.description) + "</div>" : "") +
							"</li>",
					)
					.join("") +
				"</ul></div>",
		);
	}
	panel.innerHTML = sections.join("") || '<div class="tm-muted">No domain symbols discovered.</div>';
}

function renderMatrixTab() {
	const panel = document.getElementById("panel-matrix");
	const rows = allEndpoints.map((ep) => {
		const errs =
			ep.errors.length > 0
				? ep.errors
						.map((e) => '<span class="tm-pill err tm-mono" style="margin:1px;">' + esc(e.kind) + (e.status ? " " + e.status : "") + "</span>")
						.join(" ")
				: '<span class="tm-muted">—</span>';
		const guards = [];
		if (ep.idempotency) guards.push("idem:" + ep.idempotency.key);
		if (ep.background) guards.push("bg:" + (ep.background.mode ?? "opt"));
		if (ep.observedFlows?.unitOfWork?.length) {
			guards.push(
				"tx:" + ep.observedFlows.unitOfWork.map((u) => u.repositories.join("+")).join(";"),
			);
		}
		return (
			"<tr>" +
				'<td class="tm-mono">' + esc(ep.address) + "</td>" +
				'<td><span class="tm-pill ' + (ep.mode === "command" ? "cmd" : "qry") + '">' + esc(ep.mode) + "</span></td>" +
				'<td class="tm-mono">' + esc(ep.outputType ?? "void") + "</td>" +
				"<td>" + errs + "</td>" +
				'<td class="tm-mono">' + esc(guards.join(" · ") || "—") + "</td>" +
				'<td><span class="tm-pill"><span class="tm-dot ' + esc(ep.implementation) + '"></span>' + esc(ep.implementation) + "</span></td>" +
			"</tr>"
		);
	});
	panel.innerHTML =
		'<div class="tm-table-wrap"><table class="tm-table">' +
		"<thead><tr><th>Use Case</th><th>Mode</th><th>Output</th><th>Declared Errors</th><th>Guarantees</th><th>Status</th></tr></thead>" +
		"<tbody>" + rows.join("") + "</tbody></table></div>";
}

// Pan & zoom on the SVG canvas.
(function setupPanZoom() {
	const svg = document.getElementById("graph-svg");
	let dragging = false;
	let startClient = { x: 0, y: 0 };
	let startBox = null;

	svg.addEventListener("pointerdown", (ev) => {
		if (ev.target.closest && ev.target.closest(".tm-node")) return;
		dragging = true;
		startClient = { x: ev.clientX, y: ev.clientY };
		startBox = { ...state.viewBox };
		svg.setPointerCapture(ev.pointerId);
	});
	svg.addEventListener("pointermove", (ev) => {
		if (!dragging || !startBox) return;
		const rect = svg.getBoundingClientRect();
		const dx = ((ev.clientX - startClient.x) / rect.width) * startBox.w;
		const dy = ((ev.clientY - startClient.y) / rect.height) * startBox.h;
		state.viewBox.x = startBox.x - dx;
		state.viewBox.y = startBox.y - dy;
		svg.setAttribute("viewBox", state.viewBox.x + " " + state.viewBox.y + " " + state.viewBox.w + " " + state.viewBox.h);
	});
	svg.addEventListener("pointerup", () => {
		dragging = false;
		startBox = null;
	});
	svg.addEventListener("click", (ev) => {
		if (!ev.target.closest || !ev.target.closest(".tm-node")) {
			if (state.selectedId !== null) {
				state.selectedId = null;
				renderGraph();
				renderInspector();
			}
		}
	});
	const zoom = (factor) => {
		const cx = state.viewBox.x + state.viewBox.w / 2;
		const cy = state.viewBox.y + state.viewBox.h / 2;
		state.viewBox.w = Math.max(260, Math.min(state.baseViewBox.w * 2.5, state.viewBox.w * factor));
		state.viewBox.h = Math.max(180, Math.min(state.baseViewBox.h * 2.5, state.viewBox.h * factor));
		state.viewBox.x = cx - state.viewBox.w / 2;
		state.viewBox.y = cy - state.viewBox.h / 2;
		renderGraph();
	};
	document.getElementById("zoom-in").addEventListener("click", () => zoom(0.82));
	document.getElementById("zoom-out").addEventListener("click", () => zoom(1.22));
	document.getElementById("zoom-fit").addEventListener("click", () => {
		state.viewBox = { ...state.baseViewBox };
		renderGraph();
	});
})();

// Tab, filter, search, and toggle bindings.
for (const btn of document.querySelectorAll("[data-tab]")) {
	btn.addEventListener("click", () => {
		state.tab = btn.getAttribute("data-tab");
		for (const b of document.querySelectorAll("[data-tab]")) b.classList.toggle("active", b === btn);
		document.getElementById("panel-graph").classList.toggle("tm-hidden", state.tab !== "graph");
		document.getElementById("graph-toolbar").classList.toggle("tm-hidden", state.tab !== "graph");
		document.getElementById("panel-domain").classList.toggle("tm-hidden", state.tab !== "domain");
		document.getElementById("panel-matrix").classList.toggle("tm-hidden", state.tab !== "matrix");
	});
}
for (const btn of document.querySelectorAll("[data-filter]")) {
	btn.addEventListener("click", () => {
		state.filter = btn.getAttribute("data-filter");
		for (const b of document.querySelectorAll("[data-filter]")) b.classList.toggle("active", b === btn);
		renderGraph();
	});
}
document.getElementById("search").addEventListener("input", (ev) => {
	state.query = ev.target.value;
	renderGraph();
});
document.getElementById("toggle-http").addEventListener("click", (ev) => {
	state.showHttp = !state.showHttp;
	ev.target.classList.toggle("active", state.showHttp);
	renderGraph();
});
document.getElementById("toggle-uow").addEventListener("click", (ev) => {
	state.showUow = !state.showUow;
	ev.target.classList.toggle("active", state.showUow);
	renderGraph();
});

renderStats();
renderGraph();
renderInspector();
renderDomainTab();
renderMatrixTab();
</script>
</body>
</html>
`;
}
