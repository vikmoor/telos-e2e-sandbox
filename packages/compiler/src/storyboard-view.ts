import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type {
	StoryboardScenario,
	StoryboardStep,
	StoryboardWorkerSnapshot,
} from "telos/internal/storyboard";

export type { StoryboardScenario, StoryboardStep };

export type StoryboardReport = {
	readonly version: 1;
	readonly application?: string;
	readonly generatedAt: string;
	readonly scenarios: readonly StoryboardScenario[];
};

export type RenderStoryboardHtmlOptions = {
	/** True for standalone browser files (`telos test --storyboard`); false for embedded surfaces. */
	readonly standalone?: boolean;
	/** Optional initial scenario index or substring match on scenario name. */
	readonly initialScenario?: string | number;
};

/**
 * Load and merge all worker storyboard JSON files written into `directory`.
 */
export function loadStoryboardReport(
	directory: string,
	options: { readonly root?: string; readonly application?: string } = {},
): StoryboardReport {
	const scenarios: StoryboardScenario[] = [];
	if (existsSync(directory)) {
		const files = readdirSync(directory)
			.filter((name) => name.endsWith(".json"))
			.sort();
		for (const file of files) {
			try {
				const parsed = JSON.parse(
					readFileSync(join(directory, file), "utf8"),
				) as StoryboardWorkerSnapshot;
				for (const scenario of parsed.scenarios ?? []) {
					const normalizedFile =
						options.root && scenario.file.startsWith(options.root)
							? relative(options.root, scenario.file)
							: scenario.file;
					scenarios.push({
						...scenario,
						file: normalizedFile,
					});
				}
			} catch {
				// Ignore malformed/partial worker files.
			}
		}
	}
	scenarios.sort((a, b) =>
		a.file === b.file
			? a.name.localeCompare(b.name)
			: a.file.localeCompare(b.file),
	);
	return {
		version: 1,
		...(options.application ? { application: options.application } : {}),
		generatedAt: new Date().toISOString(),
		scenarios,
	};
}

function summarizeCompact(value: unknown): string {
	if (value === undefined) return "";
	if (value === null) return "null";
	if (typeof value === "string") {
		return value.length > 48 ? `"${value.slice(0, 47)}…"` : `"${value}"`;
	}
	if (typeof value === "number" || typeof value === "boolean") {
		return String(value);
	}
	if (Array.isArray(value)) {
		return `[${value.length} item${value.length === 1 ? "" : "s"}]`;
	}
	if (typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>);
		if (entries.length === 0) return "{}";
		const parts = entries.slice(0, 4).map(([k, v]) => {
			if (typeof v === "string") {
				const clipped = v.length > 22 ? `${v.slice(0, 21)}…` : v;
				return `${k}: "${clipped}"`;
			}
			if (typeof v === "number" || typeof v === "boolean" || v === null) {
				return `${k}: ${String(v)}`;
			}
			if (Array.isArray(v)) return `${k}: [${v.length}]`;
			return `${k}: {…}`;
		});
		const suffix = entries.length > 4 ? ", …" : "";
		return `{ ${parts.join(", ")}${suffix} }`;
	}
	return String(value);
}

function renderStepMd(
	step: StoryboardStep,
	indent: number,
	includeRepos: boolean,
): string[] {
	if (!includeRepos && step.kind === "repository") return [];
	const pad = "  ".repeat(indent);
	const lines: string[] = [];
	if (step.kind === "clock") {
		const delta = step.meta?.delta ? `+${String(step.meta.delta)}` : "set";
		const to = step.meta?.to ? ` → ${String(step.meta.to)}` : "";
		lines.push(`${pad}- **CLOCK** ${delta}${to}`);
		return lines;
	}
	const label = step.method ? `${step.target}.${step.method}` : step.target;
	const tag =
		step.kind === "command"
			? "CMD"
			: step.kind === "query"
				? "QRY"
				: step.kind === "job"
					? "JOB"
					: step.kind === "transaction"
						? "TX"
						: step.kind === "enqueue"
							? step.meta?.via === "outbox"
								? "OUTBOX"
								: "ENQUEUE"
							: step.kind === "port"
								? "PORT"
								: "REPO";
	const statusLabel = step.status.replace(/_/gu, " ").toUpperCase();
	const outcome = step.error
		? `${statusLabel} (${step.error.code})`
		: statusLabel;
	const inputStr =
		step.input !== undefined ? `(${summarizeCompact(step.input)})` : "";
	const outputStr =
		step.output !== undefined && !step.error
			? ` → ${summarizeCompact(step.output)}`
			: "";
	lines.push(
		`${pad}- **[${tag}]** \`${label}\`${inputStr} — **${outcome}**${outputStr}`,
	);
	for (const child of step.children) {
		lines.push(...renderStepMd(child, indent + 1, includeRepos));
	}
	return lines;
}

/** Render a concise Markdown storyboard suitable for terminal output or PR review. */
export function renderStoryboardMarkdown(
	report: StoryboardReport,
	options: { readonly includeRepositories?: boolean } = {},
): string {
	const includeRepos = options.includeRepositories === true;
	const lines: string[] = [];
	lines.push(
		`# Test Storyboards${report.application ? `: ${report.application}` : ""}`,
	);
	lines.push("");
	lines.push(`Recorded ${report.scenarios.length} scenario(s).`);
	lines.push("");
	for (const scenario of report.scenarios) {
		const badge =
			scenario.status === "passed"
				? "PASS"
				: scenario.status === "failed"
					? "FAIL"
					: "RUN";
		lines.push(`## [${badge}] ${scenario.name}`);
		lines.push(`_${scenario.file}_ (${scenario.durationMs}ms)`);
		lines.push("");
		for (const step of scenario.steps) {
			lines.push(...renderStepMd(step, 0, includeRepos));
		}
		lines.push("");
	}
	return `${lines.join("\n").trimEnd()}\n`;
}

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
 * Render a zero-dependency, self-contained interactive HTML Storyboard viewer
 * for real `Command → Transaction/Outbox → Port/State` test execution traces.
 */
export function renderStoryboardHtml(
	report: StoryboardReport,
	options: RenderStoryboardHtmlOptions = {},
): string {
	const standalone = options.standalone === true;
	const payload = safeJson({
		report,
		initialScenario: options.initialScenario ?? null,
	});
	const title = escapeHtml(
		`Telos Storyboards${report.application ? ` — ${report.application}` : ""}`,
	);

	const standaloneCss = standalone
		? `
:root {
	--background: #0d1117;
	--foreground: #e6edf3;
	--card: #161b22;
	--card-foreground: #e6edf3;
	--muted: #1c2128;
	--muted-foreground: #8b949e;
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
	--code-background: #0d1117;
	--radius: 10px;
	--font-sans: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
	--font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
@media (prefers-color-scheme: light) {
	:root {
		--background: #ffffff;
		--foreground: #1f2328;
		--card: #f6f8fa;
		--card-foreground: #1f2328;
		--muted: #f0f3f6;
		--muted-foreground: #59636e;
		--secondary: #eaeef2;
		--secondary-foreground: #1f2328;
		--border: #d0d7de;
		--primary: #0969da;
		--primary-foreground: #ffffff;
		--accent: #8250df;
		--accent-surface: rgba(130, 80, 223, 0.1);
		--success: #1a7f37;
		--warning: #9a6700;
		--warning-surface: rgba(154, 103, 0, 0.1);
		--destructive: #cf222e;
		--destructive-surface: rgba(207, 34, 46, 0.1);
		--info: #0969da;
		--code-background: #f6f8fa;
	}
}
body {
	background: var(--background);
	color: var(--foreground);
	font-family: var(--font-sans);
	max-width: 1040px;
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
.ts-root {
	font-family: var(--font-sans);
	color: var(--foreground);
	font-size: 13px;
	line-height: 1.45;
	display: flex;
	flex-direction: column;
	gap: 12px;
}
.ts-bar {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
}
.ts-row {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 6px;
}
.ts-btn {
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
.ts-btn:hover { border-color: var(--primary); }
.ts-btn.active {
	background: var(--primary);
	color: var(--primary-foreground, #ffffff);
	border-color: var(--primary);
	font-weight: 600;
}
.ts-select {
	border: 1px solid var(--border);
	background: var(--card);
	color: var(--foreground);
	border-radius: calc(var(--radius, 8px) - 2px);
	padding: 5px 10px;
	font-size: 12px;
	font-family: var(--font-sans);
	width: 100%;
	min-width: 0;
	text-overflow: ellipsis;
}
.ts-box {
	background: var(--card);
	border: 1px solid var(--border);
	border-radius: var(--radius, 10px);
	padding: 16px;
}
.ts-pill {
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
.ts-pill.ok { border-color: var(--success); }
.ts-pill.cmd { border-color: var(--accent); background: var(--accent-surface, var(--secondary)); }
.ts-pill.qry { border-color: var(--info, var(--primary)); }
.ts-pill.warn { border-color: var(--warning); background: var(--warning-surface, var(--secondary)); }
.ts-pill.err { border-color: var(--destructive); background: var(--destructive-surface, var(--secondary)); }
.ts-dot {
	width: 7px;
	height: 7px;
	border-radius: 50%;
	display: inline-block;
	flex-shrink: 0;
}
.ts-dot.passed, .ts-dot.ok, .ts-dot.committed { background: var(--success); }
.ts-dot.failed, .ts-dot.rejected, .ts-dot.rolled_back { background: var(--destructive); }
.ts-dot.unknown { background: var(--warning); }

.ts-scenario-head {
	display: flex;
	flex-wrap: wrap;
	align-items: flex-start;
	justify-content: space-between;
	gap: 8px;
	margin-bottom: 10px;
}
.ts-scenario-title {
	font-size: 15px;
	font-weight: 600;
	margin: 0;
}
.ts-meta {
	font-size: 11.5px;
	color: var(--muted-foreground, var(--foreground));
	font-family: var(--font-mono);
	margin: 3px 0 0 0;
}
.ts-actors {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 6px;
	padding: 8px 10px;
	border-radius: calc(var(--radius, 8px) - 2px);
	background: var(--muted);
	border: 1px solid var(--border);
	margin-bottom: 14px;
	font-size: 11.5px;
}
.ts-actor-arrow {
	color: var(--muted-foreground, var(--foreground));
	font-size: 11px;
}
.ts-timeline {
	display: flex;
	flex-direction: column;
	gap: 10px;
	position: relative;
}
.ts-step {
	display: flex;
	gap: 10px;
	align-items: stretch;
}
.ts-step-num {
	width: 24px;
	height: 24px;
	border-radius: 50%;
	background: var(--secondary);
	border: 1px solid var(--border);
	color: var(--muted-foreground, var(--foreground));
	font-size: 11px;
	font-weight: 600;
	font-family: var(--font-mono);
	display: flex;
	align-items: center;
	justify-content: center;
	flex-shrink: 0;
	margin-top: 8px;
}
.ts-card {
	flex: 1;
	min-width: 0;
	background: var(--muted);
	border: 1px solid var(--border);
	border-left: 3px solid var(--border);
	border-radius: calc(var(--radius, 8px) - 2px);
	padding: 10px 12px;
}
.ts-card.kind-command { border-left-color: var(--accent); }
.ts-card.kind-query { border-left-color: var(--info, var(--primary)); }
.ts-card.kind-job { border-left-color: var(--warning); }
.ts-card.kind-port { border-left-color: var(--success); }
.ts-card.status-rejected, .ts-card.status-failed, .ts-card.status-rolled_back {
	border-left-color: var(--destructive);
}

.ts-card-head {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: space-between;
	gap: 6px;
	cursor: pointer;
}
.ts-card-left {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 6px;
	min-width: 0;
}
.ts-tag {
	font-family: var(--font-mono);
	font-size: 10px;
	font-weight: 700;
	padding: 2px 6px;
	border-radius: 4px;
	letter-spacing: 0.03em;
	background: var(--secondary);
	color: var(--foreground);
}
.ts-tag.command { background: var(--accent-surface, var(--secondary)); color: var(--accent); }
.ts-tag.query { color: var(--info, var(--primary)); }
.ts-tag.job { background: var(--warning-surface, var(--secondary)); color: var(--warning); }
.ts-tag.transaction { color: var(--success); }
.ts-tag.transaction.rolled_back { background: var(--destructive-surface, var(--secondary)); color: var(--destructive); }
.ts-tag.enqueue { background: var(--warning-surface, var(--secondary)); color: var(--warning); }
.ts-tag.port { color: var(--success); }
.ts-tag.repository { color: var(--muted-foreground, var(--foreground)); }

.ts-target {
	font-family: var(--font-mono);
	font-weight: 600;
	font-size: 12.5px;
	word-break: break-word;
}
.ts-summary {
	margin-top: 6px;
	font-family: var(--font-mono);
	font-size: 11.5px;
	color: var(--muted-foreground, var(--foreground));
	word-break: break-word;
}
.ts-summary strong {
	color: var(--foreground);
	font-weight: 600;
}
.ts-children {
	margin-top: 8px;
	padding-left: 12px;
	border-left: 1.5px dashed var(--border);
	display: flex;
	flex-direction: column;
	gap: 6px;
}
.ts-child {
	background: var(--card);
	border: 1px solid var(--border);
	border-radius: 6px;
	padding: 6px 9px;
}
.ts-child.rolled_back, .ts-child.rejected, .ts-child.failed {
	border-color: var(--destructive);
	background: var(--destructive-surface, var(--card));
}
.ts-child-head {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: space-between;
	gap: 6px;
	cursor: pointer;
}
.ts-clock-band {
	display: flex;
	align-items: center;
	gap: 10px;
	padding: 6px 12px;
	border-radius: calc(var(--radius, 8px) - 2px);
	border: 1px dashed var(--warning);
	background: var(--warning-surface, var(--muted));
	font-family: var(--font-mono);
	font-size: 11.5px;
	color: var(--foreground);
}
.ts-payload {
	margin-top: 8px;
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
	gap: 8px;
}
.ts-payload-box {
	background: var(--code-background, var(--secondary));
	border: 1px solid var(--border);
	border-radius: 6px;
	padding: 7px 9px;
}
.ts-payload-box h5 {
	margin: 0 0 4px 0;
	font-size: 10px;
	text-transform: uppercase;
	letter-spacing: 0.04em;
	color: var(--muted-foreground, var(--foreground));
}
.ts-payload-box pre {
	margin: 0;
	font-family: var(--font-mono);
	font-size: 11px;
	white-space: pre-wrap;
	word-break: break-word;
}
.ts-mono { font-family: var(--font-mono); font-size: 11.5px; }
.ts-muted { color: var(--muted-foreground, var(--foreground)); }
.ts-hidden { display: none !important; }
</style>
</head>
<body>
<div class="ts-root" id="app">
	<div class="ts-bar" style="flex-wrap:nowrap;">
		<div style="flex:1 1 auto;min-width:0;">
			<select class="ts-select" id="scenario-select" aria-label="Select test scenario"></select>
		</div>
		<div class="ts-row" style="flex-shrink:0;">
			<button class="ts-btn" id="toggle-repos" type="button">+ Repos</button>
			<button class="ts-btn" id="toggle-json" type="button">Expand JSON</button>
		</div>
	</div>
	<div class="ts-row" id="summary-pills"></div>
	<div class="ts-box" id="storyboard-stage"></div>
</div>

<script>
const DATA = ${payload};
const REPORT = DATA.report;
const SCENARIOS = REPORT.scenarios || [];

function countKinds(steps, acc) {
	for (const s of steps) {
		acc[s.kind] = (acc[s.kind] || 0) + 1;
		if (s.status === "rolled_back") {
			acc._rollbacks = (acc._rollbacks || 0) + 1;
		} else if (
			(s.kind === "command" || s.kind === "query" || s.kind === "job") &&
			(s.status === "rejected" || s.status === "failed")
		) {
			acc._rejections = (acc._rejections || 0) + 1;
		}
		countKinds(s.children || [], acc);
	}
	return acc;
}

function scenarioRichness(sc) {
	const counts = countKinds(sc.steps || [], {});
	const kinds = Object.keys(counts).filter((k) => !k.startsWith("_")).length;
	return kinds * 10 + (sc.steps?.length || 0) + (counts.transaction || 0) * 3 + (counts.enqueue || 0) * 4 + (counts.port || 0) * 4 + (counts.clock || 0) * 5;
}

function pickInitialIndex() {
	if (SCENARIOS.length === 0) return -1;
	if (typeof DATA.initialScenario === "number" && DATA.initialScenario >= 0 && DATA.initialScenario < SCENARIOS.length) {
		return DATA.initialScenario;
	}
	if (typeof DATA.initialScenario === "string" && DATA.initialScenario.trim()) {
		const q = DATA.initialScenario.toLowerCase();
		const idx = SCENARIOS.findIndex((s) => s.name.toLowerCase().includes(q) || s.file.toLowerCase().includes(q));
		if (idx >= 0) return idx;
	}
	let bestIdx = 0;
	let bestScore = -1;
	for (let i = 0; i < SCENARIOS.length; i++) {
		const score = scenarioRichness(SCENARIOS[i]);
		if (score > bestScore) {
			bestScore = score;
			bestIdx = i;
		}
	}
	return bestIdx;
}

const state = {
	selectedIndex: pickInitialIndex(),
	showRepos: false,
	expandAllJson: false,
	expandedSteps: new Set(),
};

const esc = (s) =>
	String(s ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");

function compactVal(v, depth) {
	const d = depth || 0;
	if (v === undefined) return "";
	if (v === null) return "null";
	if (typeof v === "string") return v.length > 42 ? '"' + v.slice(0, 41) + '…"' : '"' + v + '"';
	if (typeof v === "number" || typeof v === "boolean") return String(v);
	if (Array.isArray(v)) return "[" + v.length + " item" + (v.length === 1 ? "" : "s") + "]";
	if (typeof v === "object") {
		const entries = Object.entries(v);
		if (entries.length === 0) return "{}";
		const parts = entries.slice(0, 4).map(([k, val]) => {
			if (typeof val === "string") {
				const short = val.length > 22 ? val.slice(0, 21) + "…" : val;
				return k + ': "' + short + '"';
			}
			if (typeof val === "number" || typeof val === "boolean" || val === null) return k + ": " + String(val);
			if (Array.isArray(val)) return k + ": [" + val.length + "]";
			if (d === 0 && entries.length <= 2 && typeof val === "object") return k + ": " + compactVal(val, 1);
			return k + ": {…}";
		});
		return "{ " + parts.join(", ") + (entries.length > 4 ? ", …" : "") + " }";
	}
	return String(v);
}

function collectActors(steps, actors) {
	for (const s of steps) {
		if (s.kind === "command" || s.kind === "query" || s.kind === "job") {
			const mod = String(s.target).split(".")[0];
			if (mod) actors.add("module:" + mod);
		} else if (s.kind === "transaction") {
			actors.add("db:" + s.target);
		} else if (s.kind === "enqueue") {
			actors.add(s.meta?.via === "outbox" ? "outbox" : "jobs");
		} else if (s.kind === "port") {
			actors.add("port:" + s.target);
		}
		collectActors(s.children || [], actors);
	}
	return actors;
}

function outcomeBadge(step) {
	if (step.status === "committed") return '<span class="ts-pill ok"><span class="ts-dot committed"></span>COMMITTED</span>';
	if (step.status === "rolled_back") {
		const code = step.error?.code ? ": " + step.error.code : "";
		return '<span class="ts-pill err"><span class="ts-dot rolled_back"></span>ROLLED BACK' + esc(code) + "</span>";
	}
	if (step.status === "rejected") {
		const code = step.error?.code ? ": " + step.error.code : "";
		return '<span class="ts-pill err"><span class="ts-dot rejected"></span>REJECTED' + esc(code) + "</span>";
	}
	if (step.status === "failed") {
		const code = step.error?.code ? ": " + step.error.code : "";
		return '<span class="ts-pill err"><span class="ts-dot failed"></span>FAILED' + esc(code) + "</span>";
	}
	return '<span class="ts-pill ok"><span class="ts-dot ok"></span>OK</span>';
}

function tagFor(step) {
	if (step.kind === "command") return ["CMD", "command"];
	if (step.kind === "query") return ["QRY", "query"];
	if (step.kind === "job") return ["JOB", "job"];
	if (step.kind === "transaction") return ["TX", "transaction " + step.status];
	if (step.kind === "enqueue") return [step.meta?.via === "outbox" ? "OUTBOX" : "ENQUEUE", "enqueue"];
	if (step.kind === "port") return ["PORT", "port"];
	return ["REPO", "repository"];
}

function renderPayloadDrawer(step) {
	const hasAny = step.input !== undefined || step.output !== undefined || step.error !== undefined || (step.meta && Object.keys(step.meta).length > 0);
	if (!hasAny) return "";
	const open = state.expandAllJson || state.expandedSteps.has(step.id);
	if (!open) return "";
	const boxes = [];
	if (step.input !== undefined) {
		boxes.push('<div class="ts-payload-box"><h5>Input</h5><pre>' + esc(JSON.stringify(step.input, null, 2)) + "</pre></div>");
	}
	if (step.output !== undefined) {
		boxes.push('<div class="ts-payload-box"><h5>Output</h5><pre>' + esc(JSON.stringify(step.output, null, 2)) + "</pre></div>");
	}
	if (step.error !== undefined) {
		boxes.push('<div class="ts-payload-box"><h5>Error</h5><pre>' + esc(JSON.stringify(step.error, null, 2)) + "</pre></div>");
	}
	if (step.meta && Object.keys(step.meta).length > 0) {
		boxes.push('<div class="ts-payload-box"><h5>Metadata</h5><pre>' + esc(JSON.stringify(step.meta, null, 2)) + "</pre></div>");
	}
	return '<div class="ts-payload">' + boxes.join("") + "</div>";
}

function visibleChildren(step) {
	return (step.children || []).filter((c) => state.showRepos || c.kind !== "repository");
}

function renderChildStep(step) {
	const [tagText, tagCls] = tagFor(step);
	const label = step.method ? step.target + "." + step.method : step.target;
	const extraMeta =
		step.kind === "transaction" && step.meta?.idempotencyKey
			? ' <span class="ts-pill ts-mono">idem:' + esc(String(step.meta.idempotencyKey).slice(0, 12)) + "</span>"
			: "";
	const summaryParts = [];
	if (step.input !== undefined) summaryParts.push("in: " + compactVal(step.input));
	if (step.output !== undefined && !step.error) summaryParts.push("out: " + compactVal(step.output));
	const kids = visibleChildren(step);
	return (
		'<div class="ts-child ' + esc(step.status) + '">' +
			'<div class="ts-child-head" data-toggle-step="' + step.id + '">' +
				'<div class="ts-card-left">' +
					'<span class="ts-tag ' + tagCls + '">' + tagText + "</span>" +
					'<span class="ts-target">' + esc(label) + "</span>" +
					extraMeta +
				"</div>" +
				'<div class="ts-row">' +
					outcomeBadge(step) +
					(step.durationMs > 0 ? '<span class="ts-muted ts-mono">' + step.durationMs + "ms</span>" : "") +
				"</div>" +
			"</div>" +
			(summaryParts.length ? '<div class="ts-summary">' + esc(summaryParts.join("  →  ")) + "</div>" : "") +
			renderPayloadDrawer(step) +
			(kids.length ? '<div class="ts-children">' + kids.map(renderChildStep).join("") + "</div>" : "") +
		"</div>"
	);
}

function renderTopStep(step, number) {
	if (step.kind === "clock") {
		const delta = step.meta?.delta ? "+" + String(step.meta.delta) : "set";
		const span = step.meta?.from && step.meta?.to ? String(step.meta.from) + " → " + String(step.meta.to) : "";
		return (
			'<div class="ts-clock-band">' +
				'<strong>CLOCK ' + esc(delta) + "</strong>" +
				'<span class="ts-muted">' + esc(span) + "</span>" +
			"</div>"
		);
	}
	const [tagText, tagCls] = tagFor(step);
	const label = step.method ? step.target + "." + step.method : step.target;
	const inSummary = step.input !== undefined ? compactVal(step.input) : "";
	const outSummary =
		step.error
			? step.error.code + (step.error.message ? " — " + step.error.message : "")
			: step.output !== undefined
				? compactVal(step.output)
				: "void";
	const kids = visibleChildren(step);
	const hiddenRepoCount = !state.showRepos
		? (function countRepos(s) {
				let n = 0;
				for (const c of s.children || []) {
					if (c.kind === "repository") n += 1;
					n += countRepos(c);
				}
				return n;
			})(step)
		: 0;
	return (
		'<div class="ts-step">' +
			'<div class="ts-step-num">' + number + "</div>" +
			'<div class="ts-card kind-' + esc(step.kind) + " status-" + esc(step.status) + '">' +
				'<div class="ts-card-head" data-toggle-step="' + step.id + '">' +
					'<div class="ts-card-left">' +
						'<span class="ts-tag ' + tagCls + '">' + tagText + "</span>" +
						'<span class="ts-target">' + esc(label) + "</span>" +
					"</div>" +
					'<div class="ts-row">' +
						(hiddenRepoCount > 0 ? '<span class="ts-pill ts-mono">' + hiddenRepoCount + " repo" + (hiddenRepoCount === 1 ? "" : "s") + "</span>" : "") +
						outcomeBadge(step) +
						'<span class="ts-muted ts-mono">' + step.durationMs + "ms</span>" +
					"</div>" +
				"</div>" +
				'<div class="ts-summary">' +
					(inSummary ? '<span>' + esc(inSummary) + '</span> <strong>→</strong> ' : '<strong>→</strong> ') +
					'<span>' + esc(outSummary) + "</span>" +
				"</div>" +
				renderPayloadDrawer(step) +
				(kids.length ? '<div class="ts-children">' + kids.map(renderChildStep).join("") + "</div>" : "") +
			"</div>" +
		"</div>"
	);
}

function renderSelector() {
	const select = document.getElementById("scenario-select");
	if (SCENARIOS.length === 0) {
		select.innerHTML = "<option>No scenarios recorded</option>";
		select.disabled = true;
		return;
	}
	select.disabled = false;
	select.innerHTML = SCENARIOS.map((sc, i) => {
		const prefix = sc.status === "passed" ? "✓ " : sc.status === "failed" ? "✗ " : "• ";
		return '<option value="' + i + '"' + (i === state.selectedIndex ? " selected" : "") + ">" + esc(prefix + sc.name + "  (" + sc.file + ")") + "</option>";
	}).join("");
}

function renderSummaryPills() {
	const el = document.getElementById("summary-pills");
	const passed = SCENARIOS.filter((s) => s.status === "passed").length;
	const failed = SCENARIOS.filter((s) => s.status === "failed").length;
	const pills = [];
	if (REPORT.application) pills.push('<span class="ts-pill">' + esc(REPORT.application) + "</span>");
	pills.push('<span class="ts-pill">' + SCENARIOS.length + " scenario" + (SCENARIOS.length === 1 ? "" : "s") + "</span>");
	if (passed > 0) pills.push('<span class="ts-pill ok"><span class="ts-dot passed"></span>' + passed + " passed</span>");
	if (failed > 0) pills.push('<span class="ts-pill err"><span class="ts-dot failed"></span>' + failed + " failed</span>");
	if (state.selectedIndex >= 0) {
		const sc = SCENARIOS[state.selectedIndex];
		const counts = countKinds(sc.steps || [], {});
		if (counts.transaction) pills.push('<span class="ts-pill">' + counts.transaction + " tx</span>");
		if (counts.enqueue) pills.push('<span class="ts-pill warn">' + counts.enqueue + " outbox/job</span>");
		if (counts.port) pills.push('<span class="ts-pill ok">' + counts.port + " port call" + (counts.port === 1 ? "" : "s") + "</span>");
		if (counts._rollbacks) pills.push('<span class="ts-pill err">' + counts._rollbacks + " rollback" + (counts._rollbacks === 1 ? "" : "s") + "</span>");
		else if (counts._rejections) pills.push('<span class="ts-pill err">' + counts._rejections + " rejection" + (counts._rejections === 1 ? "" : "s") + "</span>");
	}
	el.innerHTML = pills.join("");
}

function renderStage() {
	const stage = document.getElementById("storyboard-stage");
	if (state.selectedIndex < 0 || !SCENARIOS[state.selectedIndex]) {
		stage.innerHTML = '<div class="ts-muted">No recorded storyboard scenarios. Run <code>telos test --storyboard</code> to capture traces from tests using <code>useTestApp()</code>.</div>';
		return;
	}
	const sc = SCENARIOS[state.selectedIndex];
	const actors = [...collectActors(sc.steps || [], new Set())];
	const actorHtml = actors.length
		? '<div class="ts-actors"><span class="ts-pill">Test</span>' +
			actors
				.map((a) => {
					const [kind, name] = a.includes(":") ? a.split(":") : [a, a];
					const cls = kind === "port" ? "ok" : kind === "outbox" || kind === "jobs" ? "warn" : kind === "module" ? "cmd" : "";
					const label = kind === "db" ? "DB:" + name : kind === "port" ? "Port:" + name : name;
					return '<span class="ts-actor-arrow">→</span><span class="ts-pill ' + cls + '">' + esc(label) + "</span>";
				})
				.join("") +
			"</div>"
		: "";

	let stepNumber = 0;
	const stepsHtml = (sc.steps || [])
		.map((step) => {
			if (step.kind !== "clock") stepNumber += 1;
			return renderTopStep(step, stepNumber);
		})
		.join("");

	stage.innerHTML =
		'<div class="ts-scenario-head">' +
			'<div>' +
				'<h3 class="ts-scenario-title">' + esc(sc.name) + "</h3>" +
				'<p class="ts-meta">' + esc(sc.file) + " · " + sc.durationMs + "ms · click any card to inspect full JSON</p>" +
			"</div>" +
			'<span class="ts-pill ' + (sc.status === "passed" ? "ok" : sc.status === "failed" ? "err" : "warn") + '">' +
				'<span class="ts-dot ' + esc(sc.status) + '"></span>' + esc(sc.status.toUpperCase()) +
			"</span>" +
		"</div>" +
		actorHtml +
		'<div class="ts-timeline">' + stepsHtml + "</div>";

	for (const el of stage.querySelectorAll("[data-toggle-step]")) {
		el.addEventListener("click", () => {
			const id = Number(el.getAttribute("data-toggle-step"));
			if (state.expandedSteps.has(id)) state.expandedSteps.delete(id);
			else state.expandedSteps.add(id);
			renderStage();
		});
	}
}

document.getElementById("scenario-select").addEventListener("change", (ev) => {
	state.selectedIndex = Number(ev.target.value);
	state.expandedSteps.clear();
	renderSummaryPills();
	renderStage();
});
document.getElementById("toggle-repos").addEventListener("click", (ev) => {
	state.showRepos = !state.showRepos;
	ev.target.classList.toggle("active", state.showRepos);
	renderStage();
});
document.getElementById("toggle-json").addEventListener("click", (ev) => {
	state.expandAllJson = !state.expandAllJson;
	ev.target.classList.toggle("active", state.expandAllJson);
	renderStage();
});

renderSelector();
renderSummaryPills();
renderStage();
</script>
</body>
</html>
`;
}
