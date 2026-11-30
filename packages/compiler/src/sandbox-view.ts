import type { WireSchema } from "telos/internal/wire";
import { compileApplication } from "./compile.ts";
import { compileDesign } from "./design.ts";
import { buildModel } from "./domain-model.ts";
import type { ApiManifest } from "./model.ts";
import type { StoryboardStep } from "./storyboard-view.ts";

export type SandboxOperation = {
	readonly address: string;
	readonly module: string;
	readonly name: string;
	readonly mode: "command" | "query" | "raw";
	readonly description?: string;
	readonly http?: { readonly method: string; readonly path: string };
	readonly background?: {
		readonly mode?: "optional" | "required";
		readonly maxAttempts?: number;
	};
	readonly idempotency?: { readonly key: string };
	readonly requestSchema?: WireSchema;
	readonly responseSchema?: WireSchema;
	readonly inputType?: string;
	readonly outputType?: string;
	readonly inputSchemaSource?: string;
	readonly errors: readonly {
		readonly kind: string;
		readonly status?: number;
	}[];
	readonly implementation: "ok" | "unimplemented" | "drifted" | "uncheckable";
};

export type SandboxModule = {
	readonly name: string;
	readonly dependsOn: readonly string[];
	readonly operations: readonly SandboxOperation[];
	readonly ports: readonly {
		readonly name: string;
		readonly interfaceType: string;
	}[];
};

export type SandboxDomainRule = {
	readonly name: string;
	readonly module?: string;
	readonly file: string;
	readonly definition: string;
	readonly description?: string;
};

export type SandboxDescriptor = {
	readonly application: string;
	readonly modules: readonly SandboxModule[];
	readonly domainRules: readonly SandboxDomainRule[];
};

export type SandboxPortEvent = {
	readonly id: number;
	readonly port: string;
	readonly method: string;
	readonly input?: unknown;
	readonly status: string;
	readonly durationMs: number;
};

export type SandboxJobSummary = {
	readonly id: string;
	readonly operation: string;
	readonly status: string;
	readonly attempts: number;
	readonly input?: unknown;
	readonly error?: { readonly code: string; readonly message: string };
};

export type SandboxStateEntry = {
	readonly address: string;
	readonly ok: boolean;
	readonly value?: unknown;
	readonly error?: string;
};

export type SandboxSnapshot = {
	readonly clock: string;
	readonly jobs: {
		readonly pending: number;
		readonly succeeded: number;
		readonly failed: number;
		readonly items: readonly SandboxJobSummary[];
	};
	readonly state: readonly SandboxStateEntry[];
	readonly timeline: readonly StoryboardStep[];
	readonly ports: readonly SandboxPortEvent[];
	readonly generatedTest: string;
};

export type RenderSandboxHtmlOptions = {
	/** True for standalone local server (`telos sandbox`); false for embedded surfaces. */
	readonly standalone?: boolean;
	/** Base path for live sandbox API endpoints (default `"/__sandbox/api"`). */
	readonly apiBase?: string;
	/** Optional pre-populated snapshot for offline/embedded preview mode (no backend calls). */
	readonly previewSnapshot?: SandboxSnapshot;
	/** Optional initial operation address to select. */
	readonly initialOperation?: string;
};

/**
 * Build a `SandboxDescriptor` combining rich domain model metadata (JSDoc,
 * Zod source, domain rules, implementation state) with compiled `WireSchema`s.
 */
export function buildSandboxDescriptor(root: string): SandboxDescriptor {
	const model = buildModel(root);
	let apis: readonly ApiManifest[] = [];
	try {
		apis = compileApplication(root).apis;
	} catch {
		try {
			apis = compileDesign(root).manifest.apis;
		} catch {
			apis = [];
		}
	}
	const apiByAddr = new Map(apis.map((a) => [a.address, a]));

	const modules: SandboxModule[] = model.modules.map((mod) => ({
		name: mod.name,
		dependsOn: mod.dependsOn,
		operations: mod.endpoints.map((ep) => {
			const manifestApi = apiByAddr.get(ep.address);
			return {
				address: ep.address,
				module: mod.name,
				name: ep.name,
				mode: ep.mode,
				...(ep.description ? { description: ep.description } : {}),
				...(ep.http ? { http: ep.http } : {}),
				...(ep.background ? { background: ep.background } : {}),
				...(ep.idempotency ? { idempotency: ep.idempotency } : {}),
				...(manifestApi?.request ? { requestSchema: manifestApi.request } : {}),
				...(manifestApi?.response
					? { responseSchema: manifestApi.response }
					: {}),
				...(ep.inputType ? { inputType: ep.inputType } : {}),
				...(ep.outputType ? { outputType: ep.outputType } : {}),
				...(ep.inputSchemaSource
					? { inputSchemaSource: ep.inputSchemaSource }
					: {}),
				errors: ep.errors,
				implementation: ep.implementation,
			};
		}),
		ports: mod.ports.map((p) => ({
			name: p.name,
			interfaceType: p.interfaceType,
		})),
	}));

	const domainRules: SandboxDomainRule[] = model.domain
		.filter((sym) => sym.kind === "function")
		.map((sym) => ({
			name: sym.name,
			...(sym.module ? { module: sym.module } : {}),
			file: sym.file,
			definition: sym.definition,
			...(sym.description ? { description: sym.description } : {}),
		}));

	return {
		application: model.application,
		modules,
		domainRules,
	};
}

/**
 * Turn an interactive sandbox timeline into a ready-to-run Vitest behavioral test.
 */
export function generateBehaviorTestFromTimeline(
	application: string,
	timeline: readonly StoryboardStep[],
): string {
	const modules = new Set<string>();
	const bodyLines: string[] = [];
	let needsAppHandle = false;

	for (const step of timeline) {
		if (step.kind === "clock") {
			needsAppHandle = true;
			if (step.method === "advance" && step.meta?.delta) {
				bodyLines.push(
					`\tapp.clock.advance(${JSON.stringify(String(step.meta.delta))});`,
				);
			} else if (step.method === "set" && step.meta?.to) {
				bodyLines.push(
					`\tapp.clock.set(${JSON.stringify(String(step.meta.to))});`,
				);
			}
			continue;
		}
		if (step.kind === "job") {
			needsAppHandle = true;
			if (bodyLines[bodyLines.length - 1] !== "\tawait app.jobs.drain();") {
				bodyLines.push("\tawait app.jobs.drain();");
			}
			continue;
		}
		if (step.kind === "enqueue") {
			const [mod, op] = step.target.split(".");
			if (mod && op) {
				modules.add(mod);
				const arg =
					step.input !== undefined
						? JSON.stringify(step.input, null, "\t")
						: "";
				const indentedArg = arg.replace(/\n/gu, "\n\t");
				bodyLines.push(`\tawait ${mod}.${op}.enqueue(${indentedArg});`);
			}
			continue;
		}
		if (step.kind !== "command" && step.kind !== "query") continue;
		const [mod, op] = step.target.split(".");
		if (!mod || !op) continue;
		modules.add(mod);
		const arg =
			step.input !== undefined ? JSON.stringify(step.input, null, "\t") : "";
		const indentedArg = arg.replace(/\n/gu, "\n\t");
		const callExpr = `${mod}.${op}(${indentedArg})`;
		if (step.status === "rejected" || step.status === "failed") {
			const code = step.error?.code ?? "error";
			bodyLines.push(
				`\tawait expect(${callExpr}).rejects.toMatchObject({ code: ${JSON.stringify(code)} });`,
			);
		} else {
			bodyLines.push(`\tawait ${callExpr};`);
		}
	}

	const sortedMods = [...modules].sort();
	const lines: string[] = [
		'import { useTestApp } from "telos/testing";',
		'import { expect, it } from "vitest";',
	];
	if (sortedMods.length > 0) {
		lines.push(`import { ${sortedMods.join(", ")} } from "~telos/clients";`);
	}
	lines.push("");
	lines.push(needsAppHandle ? "const app = useTestApp();" : "useTestApp();");
	lines.push("");
	lines.push(`it("replays ${application} sandbox scenario", async () => {`);
	if (bodyLines.length === 0) {
		lines.push("\t// Run commands in the sandbox to record steps here.");
	} else {
		lines.push(...bodyLines);
	}
	lines.push("});");
	return `${lines.join("\n")}\n`;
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
 * Render a zero-dependency, self-contained interactive Playable Sandbox UI.
 * Connects to `apiBase` when served by `telos sandbox`, or runs interactively
 * over `previewSnapshot` for embedded static previews.
 */
export function renderSandboxHtml(
	descriptor: SandboxDescriptor,
	options: RenderSandboxHtmlOptions = {},
): string {
	const standalone = options.standalone === true;
	const apiBase = options.apiBase ?? "/__sandbox/api";
	const payload = safeJson({
		descriptor,
		apiBase,
		previewSnapshot: options.previewSnapshot ?? null,
		initialOperation: options.initialOperation ?? null,
	});
	const title = escapeHtml(`Telos Sandbox — ${descriptor.application}`);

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
	max-width: 1180px;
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
.sb-root {
	font-family: var(--font-sans);
	color: var(--foreground);
	font-size: 13px;
	line-height: 1.45;
	display: flex;
	flex-direction: column;
	gap: 12px;
}
.sb-bar {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
}
.sb-row {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 6px;
}
.sb-btn {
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
.sb-btn:hover { border-color: var(--primary); }
.sb-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.sb-btn.primary {
	background: var(--primary);
	color: var(--primary-foreground, #ffffff);
	border-color: var(--primary);
	font-weight: 600;
}
.sb-btn.warn {
	border-color: var(--warning);
	background: var(--warning-surface, var(--card));
	font-weight: 600;
}
.sb-btn.danger {
	border-color: var(--destructive);
	color: var(--destructive);
}
.sb-btn.sm {
	padding: 2px 7px;
	font-size: 11px;
}
.sb-pill {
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
.sb-pill.ok { border-color: var(--success); }
.sb-pill.cmd { border-color: var(--accent); background: var(--accent-surface, var(--secondary)); }
.sb-pill.qry { border-color: var(--info, var(--primary)); }
.sb-pill.warn { border-color: var(--warning); background: var(--warning-surface, var(--secondary)); }
.sb-pill.err { border-color: var(--destructive); background: var(--destructive-surface, var(--secondary)); }
.sb-dot {
	width: 7px;
	height: 7px;
	border-radius: 50%;
	display: inline-block;
	flex-shrink: 0;
}
.sb-dot.ok, .sb-dot.committed { background: var(--success); }
.sb-dot.unimplemented { background: var(--info, var(--primary)); }
.sb-dot.drifted, .sb-dot.warn { background: var(--warning); }
.sb-dot.err, .sb-dot.rejected, .sb-dot.failed, .sb-dot.rolled_back { background: var(--destructive); }

.sb-workspace {
	display: grid;
	grid-template-columns: minmax(195px, 230px) minmax(0, 1fr);
	gap: 12px;
	align-items: start;
}
@media (max-width: 620px) {
	.sb-workspace { grid-template-columns: 1fr; }
}
.sb-box {
	background: var(--card);
	border: 1px solid var(--border);
	border-radius: var(--radius, 10px);
	padding: 16px;
}
.sb-catalog {
	background: var(--card);
	border: 1px solid var(--border);
	border-radius: var(--radius, 10px);
	padding: 12px;
	display: flex;
	flex-direction: column;
	gap: 10px;
}
.sb-mod-title {
	font-family: var(--font-mono);
	font-size: 11px;
	font-weight: 700;
	text-transform: uppercase;
	letter-spacing: 0.05em;
	color: var(--muted-foreground, var(--foreground));
	margin: 0 0 4px 2px;
}
.sb-op-list {
	display: flex;
	flex-direction: column;
	gap: 4px;
}
.sb-op-btn {
	appearance: none;
	width: 100%;
	text-align: left;
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 6px;
	padding: 6px 8px;
	border-radius: calc(var(--radius, 8px) - 3px);
	border: 1px solid transparent;
	background: var(--muted);
	color: var(--foreground);
	cursor: pointer;
	font-family: var(--font-mono);
	font-size: 11.5px;
}
.sb-op-btn:hover { border-color: var(--primary); }
.sb-op-btn.active {
	border-color: var(--primary);
	background: var(--secondary);
	font-weight: 600;
}
.sb-tag {
	font-family: var(--font-mono);
	font-size: 9.5px;
	font-weight: 700;
	padding: 1px 5px;
	border-radius: 4px;
	background: var(--secondary);
	flex-shrink: 0;
}
.sb-tag.cmd { background: var(--accent-surface, var(--secondary)); color: var(--accent); }
.sb-tag.qry { color: var(--info, var(--primary)); }
.sb-tag.bg { background: var(--warning-surface, var(--secondary)); color: var(--warning); }
.sb-tag.tx { color: var(--success); }
.sb-tag.tx.rolled_back { background: var(--destructive-surface, var(--secondary)); color: var(--destructive); }
.sb-tag.port { color: var(--success); }

.sb-field {
	display: flex;
	flex-direction: column;
	gap: 4px;
	margin-bottom: 10px;
}
.sb-label {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: space-between;
	gap: 6px;
	font-family: var(--font-mono);
	font-size: 11.5px;
	font-weight: 600;
}
.sb-input, .sb-textarea, .sb-select {
	width: 100%;
	border: 1px solid var(--border);
	background: var(--code-background, var(--muted));
	color: var(--foreground);
	border-radius: 6px;
	padding: 6px 9px;
	font-family: var(--font-mono);
	font-size: 12px;
}
.sb-textarea {
	min-height: 120px;
	resize: vertical;
}
.sb-fieldset {
	border: 1px solid var(--border);
	border-radius: 8px;
	background: var(--muted);
	padding: 10px;
	margin-bottom: 10px;
}
.sb-fieldset-head {
	display: flex;
	align-items: center;
	justify-content: space-between;
	margin-bottom: 8px;
	font-family: var(--font-mono);
	font-size: 11.5px;
	font-weight: 600;
}
.sb-chip {
	appearance: none;
	border: 1px solid var(--border);
	background: var(--secondary);
	color: var(--foreground);
	border-radius: 999px;
	padding: 1px 7px;
	font-size: 10.5px;
	font-family: var(--font-mono);
	cursor: pointer;
}
.sb-chip:hover { border-color: var(--primary); color: var(--primary); }

.sb-result {
	margin-top: 12px;
	background: var(--muted);
	border: 1px solid var(--border);
	border-radius: 8px;
	padding: 10px 12px;
}
.sb-result.err {
	border-color: var(--destructive);
	background: var(--destructive-surface, var(--muted));
}
.sb-code {
	font-family: var(--font-mono);
	font-size: 11.5px;
	background: var(--code-background, var(--secondary));
	border: 1px solid var(--border);
	border-radius: 6px;
	padding: 8px 10px;
	overflow-x: auto;
	white-space: pre-wrap;
	word-break: break-word;
	margin: 6px 0 0 0;
}
.sb-grid {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
	gap: 10px;
}
.sb-subcard {
	background: var(--muted);
	border: 1px solid var(--border);
	border-radius: 8px;
	padding: 10px 12px;
}
.sb-subcard h4 {
	margin: 0 0 6px 0;
	font-family: var(--font-mono);
	font-size: 11.5px;
	color: var(--foreground);
}
.sb-trace-list {
	display: flex;
	flex-direction: column;
	gap: 7px;
}
.sb-trace-item {
	background: var(--muted);
	border: 1px solid var(--border);
	border-left: 3px solid var(--border);
	border-radius: 6px;
	padding: 8px 10px;
}
.sb-trace-item.command { border-left-color: var(--accent); }
.sb-trace-item.query { border-left-color: var(--info, var(--primary)); }
.sb-trace-item.job { border-left-color: var(--warning); }
.sb-trace-item.clock { border-left-color: var(--warning); border-style: dashed; background: var(--warning-surface, var(--muted)); }
.sb-trace-item.rejected, .sb-trace-item.failed, .sb-trace-item.rolled_back { border-left-color: var(--destructive); }
.sb-trace-kids {
	margin-top: 6px;
	padding-left: 10px;
	border-left: 1.5px dashed var(--border);
	display: flex;
	flex-direction: column;
	gap: 4px;
}
.sb-mono { font-family: var(--font-mono); font-size: 11.5px; }
.sb-muted { color: var(--muted-foreground, var(--foreground)); }
.sb-hidden { display: none !important; }
</style>
</head>
<body>
<div class="sb-root" id="app">
	<div class="sb-bar">
		<div class="sb-row">
			<span class="sb-pill" id="app-name"></span>
			<span class="sb-pill ok" id="mode-pill"></span>
			<span class="sb-pill sb-mono" id="clock-pill"></span>
		</div>
		<div class="sb-row">
			<button class="sb-btn sm" data-advance="1h" type="button">+1h</button>
			<button class="sb-btn sm" data-advance="1d" type="button">+1d</button>
			<button class="sb-btn sm" data-advance="7d" type="button">+7d</button>
			<button class="sb-btn sm warn" id="btn-drain" type="button">Drain Jobs (0)</button>
			<button class="sb-btn sm danger" id="btn-reset" type="button">Reset World</button>
		</div>
	</div>

	<div class="sb-workspace">
		<div class="sb-catalog" id="catalog"></div>
		<div class="sb-box" id="runner"></div>
	</div>

	<div class="sb-box">
		<div class="sb-bar" style="margin-bottom:10px;">
			<div class="sb-row" role="tablist">
				<button class="sb-btn primary" data-world-tab="state" type="button">Live State</button>
				<button class="sb-btn" data-world-tab="timeline" type="button" id="tab-timeline">Session Trace (0)</button>
				<button class="sb-btn" data-world-tab="ports" type="button" id="tab-ports">Port Events (0)</button>
				<button class="sb-btn" data-world-tab="rules" type="button">Domain Rules</button>
				<button class="sb-btn" data-world-tab="test" type="button">Vitest Spec</button>
			</div>
			<div class="sb-row">
				<button class="sb-btn sm sb-hidden" id="btn-toggle-repos" type="button">+ Repos</button>
				<button class="sb-btn sm sb-hidden" id="btn-copy-test" type="button">Copy Test</button>
			</div>
		</div>
		<div id="world-content"></div>
	</div>
</div>

<script>
const BOOT = ${payload};
const DESC = BOOT.descriptor;
const API_BASE = BOOT.apiBase;
const IS_PREVIEW = BOOT.previewSnapshot !== null;
const ALL_OPS = DESC.modules.flatMap((m) => m.operations);

function makeUuid() {
	if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
	return "00000000-0000-4000-8000-" + Math.floor(Math.random() * 1e12).toString().padStart(12, "0");
}

function defaultForSchema(schema, keyHint) {
	if (!schema) return undefined;
	const k = String(keyHint || "").toLowerCase();
	switch (schema.kind) {
		case "string":
			if (k.includes("email")) return "customer@example.com";
			if (k === "id" || k.endsWith("id")) return makeUuid();
			if (k === "sku") return "apple";
			if (k === "name" || k === "title") return "Apple";
			return "";
		case "number":
			if (k.includes("cents") || k.includes("price") || k.includes("amount")) return 100;
			if (k.includes("qty") || k.includes("quantity")) return 1;
			if (k.includes("stock") || k.includes("count")) return 5;
			return 0;
		case "boolean":
			return false;
		case "null":
			return null;
		case "literal":
			return schema.value;
		case "array":
			return [defaultForSchema(schema.items, "")];
		case "record":
			return {};
		case "object": {
			const out = {};
			for (const [prop, meta] of Object.entries(schema.properties || {})) {
				if (!meta.optional) out[prop] = defaultForSchema(meta.schema, prop);
			}
			return out;
		}
		case "union": {
			const first = (schema.variants || [])[0];
			return first ? defaultForSchema(first, keyHint) : "";
		}
		default:
			return {};
	}
}

function literalOptions(schema) {
	if (!schema || schema.kind !== "union") return null;
	const lits = [];
	for (const v of schema.variants || []) {
		if (v.kind === "literal") lits.push(v.value);
		else return null;
	}
	return lits.length > 0 ? lits : null;
}

const initialOp =
	ALL_OPS.find((o) => o.address === BOOT.initialOperation) ||
	ALL_OPS.find((o) => o.mode === "command" && o.background?.mode !== "required") ||
	ALL_OPS[0] ||
	null;

const state = {
	selectedAddress: initialOp ? initialOp.address : null,
	editorMode: "form",
	formValues: {},
	rawJson: {},
	busy: false,
	lastResult: null,
	worldTab: "state",
	showRepos: false,
	snapshot: BOOT.previewSnapshot || {
		clock: "2026-01-01T00:00:00.000Z",
		jobs: { pending: 0, succeeded: 0, failed: 0, items: [] },
		state: [],
		timeline: [],
		ports: [],
		generatedTest: "",
	},
};

const esc = (s) =>
	String(s ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");

function currentOp() {
	return ALL_OPS.find((o) => o.address === state.selectedAddress) || null;
}

function ensureDraft(op) {
	if (!op) return;
	if (!(op.address in state.formValues)) {
		const def = op.requestSchema ? defaultForSchema(op.requestSchema, "") : undefined;
		state.formValues[op.address] = def;
		state.rawJson[op.address] = def === undefined ? "" : JSON.stringify(def, null, 2);
	}
}

function collectKnownIds() {
	const found = [];
	const seen = new Set();
	const scan = (val, source) => {
		if (!val || typeof val !== "object") return;
		if (Array.isArray(val)) {
			for (const item of val) scan(item, source);
			return;
		}
		if (typeof val.id === "string" && !seen.has(val.id)) {
			seen.add(val.id);
			const hint = val.sku || val.name || val.customerEmail || val.status || source;
			found.push({ id: val.id, label: String(hint).slice(0, 18) + " (" + val.id.slice(0, 6) + "…)" });
		}
		for (const v of Object.values(val)) {
			if (v && typeof v === "object") scan(v, source);
		}
	};
	for (const entry of state.snapshot.state || []) {
		if (entry.ok) scan(entry.value, entry.address.split(".")[1] || "item");
	}
	for (const step of state.snapshot.timeline || []) {
		if (step.output) scan(step.output, step.target.split(".")[1] || "item");
	}
	return found.slice(0, 8);
}

function getAtPath(obj, path) {
	let cur = obj;
	for (const seg of path) {
		if (cur == null) return undefined;
		cur = cur[seg];
	}
	return cur;
}

function setAtPath(root, path, value) {
	if (path.length === 0) return value;
	const clone = Array.isArray(root) ? [...root] : { ...(root || {}) };
	let cur = clone;
	for (let i = 0; i < path.length - 1; i++) {
		const seg = path[i];
		const nextSeg = path[i + 1];
		const existing = cur[seg];
		cur[seg] = Array.isArray(existing)
			? [...existing]
			: existing && typeof existing === "object"
				? { ...existing }
				: typeof nextSeg === "number"
					? []
					: {};
		cur = cur[seg];
	}
	const last = path[path.length - 1];
	if (value === undefined && !Array.isArray(cur)) delete cur[last];
	else cur[last] = value;
	return clone;
}

function renderSchemaField(schema, path, label, optional, knownIds) {
	const pathStr = JSON.stringify(path);
	const val = getAtPath(state.formValues[state.selectedAddress], path);
	const lits = literalOptions(schema);

	if (lits) {
		const opts = (optional ? ['<option value="">(omit)</option>'] : []).concat(
			lits.map((v) => '<option value="' + esc(v) + '"' + (val === v ? " selected" : "") + ">" + esc(v) + "</option>"),
		);
		return (
			'<div class="sb-field">' +
				'<label class="sb-label"><span>' + esc(label) + (optional ? ' <span class="sb-muted">(optional)</span>' : "") + "</span></label>" +
				'<select class="sb-select" data-path="' + esc(pathStr) + '" data-kind="enum">' + opts.join("") + "</select>" +
			"</div>"
		);
	}

	if (schema.kind === "object") {
		const props = Object.entries(schema.properties || {});
		const inner = props
			.map(([k, meta]) => renderSchemaField(meta.schema, [...path, k], k, meta.optional, knownIds))
			.join("");
		if (path.length === 0 || typeof path[path.length - 1] === "number") {
			return inner || '<div class="sb-muted">No input fields.</div>';
		}
		return (
			'<div class="sb-fieldset">' +
				'<div class="sb-fieldset-head"><span>' + esc(label) + "</span></div>" +
				inner +
			"</div>"
		);
	}

	if (schema.kind === "array") {
		const arr = Array.isArray(val) ? val : [];
		const rows = arr
			.map((_, idx) =>
				'<div class="sb-fieldset" style="margin-bottom:6px;">' +
					'<div class="sb-fieldset-head"><span>' + esc(label) + "[" + idx + "]</span>" +
						'<button class="sb-btn sm" type="button" data-arr-del="' + esc(pathStr) + '" data-idx="' + idx + '">Remove</button>' +
					"</div>" +
					renderSchemaField(schema.items, [...path, idx], "item", false, knownIds) +
				"</div>",
			)
			.join("");
		return (
			'<div class="sb-field">' +
				'<div class="sb-label"><span>' + esc(label) + " (" + arr.length + ")</span>" +
					'<button class="sb-btn sm" type="button" data-arr-add="' + esc(pathStr) + '">+ Add</button>' +
				"</div>" +
				(rows || '<div class="sb-muted sb-mono" style="margin-bottom:4px;">[] (empty array — great for testing empty validation!)</div>') +
			"</div>"
		);
	}

	if (schema.kind === "boolean") {
		return (
			'<div class="sb-field">' +
				'<label class="sb-label" style="justify-content:flex-start;">' +
					'<input type="checkbox" data-path="' + esc(pathStr) + '" data-kind="boolean"' + (val ? " checked" : "") + " /> " +
					'<span>' + esc(label) + "</span>" +
				"</label>" +
			"</div>"
		);
	}

	if (schema.kind === "number") {
		return (
			'<div class="sb-field">' +
				'<label class="sb-label"><span>' + esc(label) + (optional ? ' <span class="sb-muted">(optional)</span>' : "") + "</span></label>" +
				'<input class="sb-input" type="number" step="any" data-path="' + esc(pathStr) + '" data-kind="number" value="' + (val === undefined ? "" : esc(val)) + '" />' +
			"</div>"
		);
	}

	const lower = String(label).toLowerCase();
	const isIdLike = lower === "id" || lower.endsWith("id");
	const isRequestId =
		lower.includes("checkout") ||
		lower.includes("adjustment") ||
		lower.includes("request") ||
		lower.includes("idempotency");
	const chips = [];
	if (isIdLike) {
		chips.push('<button class="sb-chip" type="button" data-uuid-path="' + esc(pathStr) + '">↻ UUID</button>');
		if (!isRequestId) {
			for (const item of knownIds) {
				chips.push(
					'<button class="sb-chip" type="button" data-fill-path="' + esc(pathStr) + '" data-fill-val="' + esc(item.id) + '">' + esc(item.label) + "</button>",
				);
			}
		}
	}
	return (
		'<div class="sb-field">' +
			'<div class="sb-label"><span>' + esc(label) + (optional ? ' <span class="sb-muted">(optional)</span>' : "") + "</span>" +
				(chips.length ? '<div class="sb-row">' + chips.join("") + "</div>" : "") +
			"</div>" +
			'<input class="sb-input" type="text" data-path="' + esc(pathStr) + '" data-kind="string" value="' + (val === undefined ? "" : esc(val)) + '" />' +
		"</div>"
	);
}

function renderHeader() {
	document.getElementById("app-name").textContent = DESC.application;
	document.getElementById("mode-pill").innerHTML = IS_PREVIEW
		? '<span class="sb-dot warn"></span>Interactive Preview'
		: '<span class="sb-dot ok"></span>In-Memory PGlite';
	document.getElementById("clock-pill").textContent = "⏱ " + state.snapshot.clock;
	const pending = state.snapshot.jobs?.pending ?? 0;
	const drainBtn = document.getElementById("btn-drain");
	drainBtn.textContent = "Drain Jobs (" + pending + ")";
	drainBtn.disabled = state.busy;
	document.getElementById("btn-reset").disabled = state.busy;
	document.getElementById("tab-timeline").textContent = "Session Trace (" + (state.snapshot.timeline?.length || 0) + ")";
	document.getElementById("tab-ports").textContent = "Port Events (" + (state.snapshot.ports?.length || 0) + ")";
}

function renderCatalog() {
	const el = document.getElementById("catalog");
	el.innerHTML = DESC.modules
		.map((mod) => {
			const ops = mod.operations
				.filter((o) => o.mode !== "raw")
				.map((op) => {
					const isBgOnly = op.background?.mode === "required";
					const tag = isBgOnly ? "BG" : op.mode === "command" ? "CMD" : "QRY";
					const tagCls = isBgOnly ? "bg" : op.mode === "command" ? "cmd" : "qry";
					const active = op.address === state.selectedAddress ? " active" : "";
					return (
						'<button class="sb-op-btn' + active + '" type="button" data-select-op="' + esc(op.address) + '">' +
							'<span style="display:flex;align-items:center;gap:6px;min-width:0;">' +
								'<span class="sb-tag ' + tagCls + '">' + tag + "</span>" +
								'<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(op.name) + "</span>" +
							"</span>" +
							'<span class="sb-dot ' + esc(op.implementation) + '"></span>' +
						"</button>"
					);
				})
				.join("");
			return '<div><div class="sb-mod-title">' + esc(mod.name) + '</div><div class="sb-op-list">' + ops + "</div></div>";
		})
		.join("");

	for (const btn of el.querySelectorAll("[data-select-op]")) {
		btn.addEventListener("click", () => {
			state.selectedAddress = btn.getAttribute("data-select-op");
			state.lastResult = null;
			renderAll();
		});
	}
}

function renderInlineTrace(steps) {
	if (!steps || steps.length === 0) return "";
	const badges = [];
	const walk = (list) => {
		for (const s of list) {
			if (s.kind === "transaction") {
				const ok = s.status === "committed";
				badges.push(
					'<span class="sb-pill ' + (ok ? "ok" : "err") + ' sb-mono">' +
						'<span class="sb-dot ' + esc(s.status) + '"></span>TX:' + esc(s.target) + " " +
						(ok ? "COMMITTED" : "ROLLED BACK" + (s.error?.code ? " (" + esc(s.error.code) + ")" : "")) +
					"</span>",
				);
			} else if (s.kind === "enqueue") {
				badges.push('<span class="sb-pill warn sb-mono">OUTBOX → ' + esc(s.target) + "</span>");
			} else if (s.kind === "port") {
				badges.push('<span class="sb-pill ok sb-mono">PORT → ' + esc(s.target + "." + (s.method || "")) + "</span>");
			}
			walk(s.children || []);
		}
	};
	walk(steps);
	return badges.length ? '<div class="sb-row" style="margin-top:8px;">' + badges.join("") + "</div>" : "";
}

function renderRunner() {
	const box = document.getElementById("runner");
	const op = currentOp();
	if (!op) {
		box.innerHTML = '<div class="sb-muted">No operations declared.</div>';
		return;
	}
	ensureDraft(op);
	const knownIds = collectKnownIds();
	const isBgOnly = op.background?.mode === "required";

	const errPills = op.errors
		.map((e) => '<span class="sb-pill err sb-mono">' + esc(e.kind) + (e.status ? " " + e.status : "") + "</span>")
		.join("");

	const editorHtml =
		state.editorMode === "json"
			? '<textarea class="sb-textarea" id="raw-json">' + esc(state.rawJson[op.address] ?? "") + "</textarea>"
			: op.requestSchema
				? renderSchemaField(op.requestSchema, [], "input", false, knownIds)
				: '<div class="sb-muted" style="margin-bottom:10px;">This operation takes no input parameters.</div>';

	const last = state.lastResult;
	const resultHtml = last
		? '<div class="sb-result ' + (last.ok ? "" : "err") + '">' +
				'<div class="sb-bar">' +
					'<span class="sb-pill ' + (last.ok ? "ok" : "err") + '">' +
						'<span class="sb-dot ' + (last.ok ? "ok" : "rejected") + '"></span>' +
						(last.ok ? "OK" : esc((last.kind || "ERROR").toUpperCase() + (last.error?.code ? ": " + last.error.code : ""))) +
					"</span>" +
					'<span class="sb-muted sb-mono">' + esc(last.address) + "</span>" +
				"</div>" +
				renderInlineTrace(last.steps) +
				'<pre class="sb-code">' + esc(JSON.stringify(last.ok ? (last.value ?? null) : last.error, null, 2)) + "</pre>" +
			"</div>"
		: "";

	box.innerHTML =
		'<div class="sb-bar" style="margin-bottom:8px;">' +
			'<div>' +
				'<div class="sb-mono" style="font-size:15px;font-weight:700;">' + esc(op.address) + "</div>" +
				(op.http ? '<div class="sb-muted sb-mono" style="margin-top:2px;">' + esc(op.http.method + " " + op.http.path) + "</div>" : "") +
			"</div>" +
			'<div class="sb-row">' +
				'<button class="sb-btn sm' + (state.editorMode === "form" ? " primary" : "") + '" id="mode-form" type="button">Form</button>' +
				'<button class="sb-btn sm' + (state.editorMode === "json" ? " primary" : "") + '" id="mode-json" type="button">JSON</button>' +
			"</div>" +
		"</div>" +
		(op.description ? '<p style="margin:0 0 8px 0;">' + esc(op.description) + "</p>" : "") +
		(errPills ? '<div class="sb-row" style="margin-bottom:10px;"><span class="sb-muted" style="font-size:11px;">Declared errors:</span>' + errPills + "</div>" : "") +
		'<div id="editor-body">' + editorHtml + "</div>" +
		'<div class="sb-row" style="margin-top:10px;">' +
			(!isBgOnly
				? '<button class="sb-btn primary" id="btn-run" type="button"' + (state.busy ? " disabled" : "") + ">Run " + esc(op.name) + "</button>"
				: "") +
			(op.background
				? '<button class="sb-btn warn" id="btn-enqueue" type="button"' + (state.busy ? " disabled" : "") + ">Enqueue Job</button>"
				: "") +
			(op.requestSchema
				? '<button class="sb-btn" id="btn-reset-form" type="button">Reset Form</button>'
				: "") +
		"</div>" +
		resultHtml;

	document.getElementById("mode-form").addEventListener("click", () => {
		if (state.editorMode === "json") {
			try {
				const raw = document.getElementById("raw-json").value.trim();
				state.rawJson[op.address] = raw;
				state.formValues[op.address] = raw ? JSON.parse(raw) : undefined;
			} catch {
				// Keep last valid form draft if JSON was incomplete.
			}
		}
		state.editorMode = "form";
		renderRunner();
	});
	document.getElementById("mode-json").addEventListener("click", () => {
		state.rawJson[op.address] =
			state.formValues[op.address] === undefined
				? ""
				: JSON.stringify(state.formValues[op.address], null, 2);
		state.editorMode = "json";
		renderRunner();
	});

	if (state.editorMode === "json") {
		document.getElementById("raw-json").addEventListener("input", (ev) => {
			state.rawJson[op.address] = ev.target.value;
		});
	} else {
		for (const input of box.querySelectorAll("[data-path]")) {
			const path = JSON.parse(input.getAttribute("data-path"));
			const kind = input.getAttribute("data-kind");
			input.addEventListener("input", () => {
				let nextVal;
				if (kind === "boolean") nextVal = input.checked;
				else if (kind === "number") nextVal = input.value === "" ? undefined : Number(input.value);
				else if (kind === "enum") nextVal = input.value === "" ? undefined : input.value;
				else nextVal = input.value;
				state.formValues[op.address] = setAtPath(state.formValues[op.address], path, nextVal);
				state.rawJson[op.address] = JSON.stringify(state.formValues[op.address], null, 2);
			});
			if (kind === "boolean" || kind === "enum") {
				input.addEventListener("change", () => {
					const nextVal = kind === "boolean" ? input.checked : input.value === "" ? undefined : input.value;
					state.formValues[op.address] = setAtPath(state.formValues[op.address], path, nextVal);
					state.rawJson[op.address] = JSON.stringify(state.formValues[op.address], null, 2);
				});
			}
		}
		for (const btn of box.querySelectorAll("[data-uuid-path]")) {
			btn.addEventListener("click", () => {
				const path = JSON.parse(btn.getAttribute("data-uuid-path"));
				state.formValues[op.address] = setAtPath(state.formValues[op.address], path, makeUuid());
				renderRunner();
			});
		}
		for (const btn of box.querySelectorAll("[data-fill-path]")) {
			btn.addEventListener("click", () => {
				const path = JSON.parse(btn.getAttribute("data-fill-path"));
				const val = btn.getAttribute("data-fill-val");
				state.formValues[op.address] = setAtPath(state.formValues[op.address], path, val);
				renderRunner();
			});
		}
		for (const btn of box.querySelectorAll("[data-arr-add]")) {
			btn.addEventListener("click", () => {
				const path = JSON.parse(btn.getAttribute("data-arr-add"));
				const arrSchema = findSchemaAt(op.requestSchema, path);
				const currentArr = Array.isArray(getAtPath(state.formValues[op.address], path))
					? [...getAtPath(state.formValues[op.address], path)]
					: [];
				currentArr.push(defaultForSchema(arrSchema?.items, ""));
				state.formValues[op.address] = setAtPath(state.formValues[op.address], path, currentArr);
				renderRunner();
			});
		}
		for (const btn of box.querySelectorAll("[data-arr-del]")) {
			btn.addEventListener("click", () => {
				const path = JSON.parse(btn.getAttribute("data-arr-del"));
				const idx = Number(btn.getAttribute("data-idx"));
				const currentArr = Array.isArray(getAtPath(state.formValues[op.address], path))
					? [...getAtPath(state.formValues[op.address], path)]
					: [];
				currentArr.splice(idx, 1);
				state.formValues[op.address] = setAtPath(state.formValues[op.address], path, currentArr);
				renderRunner();
			});
		}
	}

	const runBtn = document.getElementById("btn-run");
	if (runBtn) runBtn.addEventListener("click", () => executeOperation(op, false));
	const enqBtn = document.getElementById("btn-enqueue");
	if (enqBtn) enqBtn.addEventListener("click", () => executeOperation(op, true));
	const resetFormBtn = document.getElementById("btn-reset-form");
	if (resetFormBtn) {
		resetFormBtn.addEventListener("click", () => {
			delete state.formValues[op.address];
			ensureDraft(op);
			renderRunner();
		});
	}
}

function findSchemaAt(schema, path) {
	let cur = schema;
	for (const seg of path) {
		if (!cur) return null;
		if (cur.kind === "object") cur = cur.properties?.[seg]?.schema;
		else if (cur.kind === "array") cur = cur.items;
		else return null;
	}
	return cur;
}

function currentInputPayload(op) {
	if (!op.requestSchema) return undefined;
	if (state.editorMode === "json") {
		const raw = (state.rawJson[op.address] ?? "").trim();
		return raw ? JSON.parse(raw) : undefined;
	}
	return state.formValues[op.address];
}

async function callApi(path, body) {
	const res = await fetch(API_BASE + path, {
		method: body === undefined ? "GET" : "POST",
		headers: body === undefined ? {} : { "content-type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	return res.json();
}

async function executeOperation(op, asEnqueue) {
	let input;
	try {
		input = currentInputPayload(op);
	} catch (err) {
		state.lastResult = {
			ok: false,
			kind: "invalid",
			address: op.address,
			error: { code: "invalid_json", message: String(err) },
		};
		renderRunner();
		return;
	}
	if (IS_PREVIEW) {
		state.lastResult = {
			ok: true,
			address: op.address,
			value: {
				previewOnly: true,
				note: "Run 'telos sandbox' locally to execute commands live against an in-memory PGlite database.",
				submittedInput: input ?? null,
			},
		};
		renderRunner();
		return;
	}
	state.busy = true;
	renderAll();
	try {
		const res = await callApi(asEnqueue ? "/enqueue" : "/invoke", {
			address: op.address,
			...(input === undefined ? {} : { input }),
		});
		state.lastResult = {
			ok: res.ok,
			kind: res.kind,
			address: op.address,
			value: res.value,
			error: res.error,
			steps: res.steps,
		};
		if (res.snapshot) state.snapshot = res.snapshot;
	} catch (err) {
		state.lastResult = {
			ok: false,
			kind: "failed",
			address: op.address,
			error: { code: "network_error", message: String(err) },
		};
	} finally {
		state.busy = false;
		renderAll();
	}
}

function renderTraceNode(step) {
	if (!state.showRepos && step.kind === "repository") return "";
	if (step.kind === "clock") {
		return (
			'<div class="sb-trace-item clock sb-mono">' +
				'<strong>⏱ CLOCK +' + esc(step.meta?.delta || "set") + "</strong> " +
				'<span class="sb-muted">' + esc((step.meta?.from || "") + " → " + (step.meta?.to || "")) + "</span>" +
			"</div>"
		);
	}
	const label = step.method ? step.target + "." + step.method : step.target;
	const tag =
		step.kind === "command" ? ["CMD", "cmd"]
		: step.kind === "query" ? ["QRY", "qry"]
		: step.kind === "job" ? ["JOB", "bg"]
		: step.kind === "transaction" ? ["TX", "tx " + step.status]
		: step.kind === "enqueue" ? ["OUTBOX", "bg"]
		: step.kind === "port" ? ["PORT", "port"]
		: ["REPO", ""];
	const ok = step.status === "ok" || step.status === "committed";
	const statusText = step.status.replace(/_/g, " ").toUpperCase() + (step.error?.code ? ": " + step.error.code : "");
	const kids = (step.children || []).map(renderTraceNode).filter(Boolean).join("");
	return (
		'<div class="sb-trace-item ' + esc(step.kind) + " " + esc(step.status) + '">' +
			'<div class="sb-bar">' +
				'<div class="sb-row">' +
					'<span class="sb-tag ' + tag[1] + '">' + tag[0] + "</span>" +
					'<span class="sb-mono" style="font-weight:600;">' + esc(label) + "</span>" +
				"</div>" +
				'<span class="sb-pill ' + (ok ? "ok" : "err") + '"><span class="sb-dot ' + esc(step.status) + '"></span>' + esc(statusText) + "</span>" +
			"</div>" +
			(kids ? '<div class="sb-trace-kids">' + kids + "</div>" : "") +
		"</div>"
	);
}

function renderWorld() {
	const el = document.getElementById("world-content");
	document.getElementById("btn-toggle-repos").classList.toggle("sb-hidden", state.worldTab !== "timeline");
	document.getElementById("btn-copy-test").classList.toggle("sb-hidden", state.worldTab !== "test");
	for (const btn of document.querySelectorAll("[data-world-tab]")) {
		btn.classList.toggle("primary", btn.getAttribute("data-world-tab") === state.worldTab);
	}

	if (state.worldTab === "state") {
		const entries = state.snapshot.state || [];
		if (entries.length === 0) {
			el.innerHTML = '<div class="sb-muted">No zero-argument read queries discovered for live state snapshots.</div>';
			return;
		}
		el.innerHTML =
			'<div class="sb-grid">' +
			entries
				.map(
					(e) =>
						'<div class="sb-subcard">' +
							"<h4>" + esc(e.address) + "</h4>" +
							'<pre class="sb-code">' + esc(e.ok ? JSON.stringify(e.value, null, 2) : "Error: " + e.error) + "</pre>" +
						"</div>",
				)
				.join("") +
			"</div>";
		return;
	}

	if (state.worldTab === "timeline") {
		const steps = state.snapshot.timeline || [];
		if (steps.length === 0) {
			el.innerHTML = '<div class="sb-muted">Run a command or query above to record live causal traces here.</div>';
			return;
		}
		el.innerHTML = '<div class="sb-trace-list">' + steps.map(renderTraceNode).join("") + "</div>";
		return;
	}

	if (state.worldTab === "ports") {
		const ports = state.snapshot.ports || [];
		if (ports.length === 0) {
			el.innerHTML = '<div class="sb-muted">No outgoing port calls recorded yet. Enqueue a job and click Drain Jobs to watch port events fire.</div>';
			return;
		}
		el.innerHTML =
			'<div class="sb-trace-list">' +
			ports
				.map(
					(p) =>
						'<div class="sb-subcard">' +
							'<div class="sb-bar">' +
								'<span class="sb-mono" style="font-weight:600;"><span class="sb-tag port">PORT</span> ' + esc(p.port + "." + p.method) + "</span>" +
								'<span class="sb-pill ok">' + esc(p.status.toUpperCase()) + "</span>" +
							"</div>" +
							'<pre class="sb-code">' + esc(JSON.stringify(p.input ?? null, null, 2)) + "</pre>" +
						"</div>",
				)
				.join("") +
			"</div>";
		return;
	}

	if (state.worldTab === "rules") {
		const rules = DESC.domainRules || [];
		if (rules.length === 0) {
			el.innerHTML = '<div class="sb-muted">No pure domain functions discovered.</div>';
			return;
		}
		el.innerHTML =
			'<div class="sb-grid">' +
			rules
				.map(
					(r) =>
						'<div class="sb-subcard">' +
							"<h4>" + esc(r.name) + (r.module ? ' <span class="sb-muted">(' + esc(r.module) + ")</span>" : "") + "</h4>" +
							'<pre class="sb-code">' + esc(r.definition) + "</pre>" +
							(r.description ? '<div class="sb-muted" style="margin-top:6px;">' + esc(r.description) + "</div>" : "") +
						"</div>",
				)
				.join("") +
			"</div>";
		return;
	}

	el.innerHTML = '<pre class="sb-code" id="generated-test-code">' + esc(state.snapshot.generatedTest || "// No actions recorded yet.") + "</pre>";
}

function renderAll() {
	renderHeader();
	renderCatalog();
	renderRunner();
	renderWorld();
}

for (const btn of document.querySelectorAll("[data-world-tab]")) {
	btn.addEventListener("click", () => {
		state.worldTab = btn.getAttribute("data-world-tab");
		renderWorld();
	});
}
document.getElementById("btn-toggle-repos").addEventListener("click", (ev) => {
	state.showRepos = !state.showRepos;
	ev.target.classList.toggle("primary", state.showRepos);
	renderWorld();
});
document.getElementById("btn-copy-test").addEventListener("click", async (ev) => {
	try {
		await navigator.clipboard.writeText(state.snapshot.generatedTest || "");
		ev.target.textContent = "Copied!";
		setTimeout(() => { ev.target.textContent = "Copy Test"; }, 1400);
	} catch {
		ev.target.textContent = "Select & Copy";
	}
});

for (const btn of document.querySelectorAll("[data-advance]")) {
	btn.addEventListener("click", async () => {
		if (IS_PREVIEW) return;
		state.busy = true;
		renderHeader();
		try {
			state.snapshot = await callApi("/clock/advance", { duration: btn.getAttribute("data-advance") });
		} finally {
			state.busy = false;
			renderAll();
		}
	});
}
document.getElementById("btn-drain").addEventListener("click", async () => {
	if (IS_PREVIEW) return;
	state.busy = true;
	renderHeader();
	try {
		const res = await callApi("/jobs/drain", {});
		if (res.snapshot) state.snapshot = res.snapshot;
	} finally {
		state.busy = false;
		renderAll();
	}
});
document.getElementById("btn-reset").addEventListener("click", async () => {
	if (IS_PREVIEW) return;
	state.busy = true;
	renderHeader();
	try {
		state.snapshot = await callApi("/reset", {});
		state.lastResult = null;
	} finally {
		state.busy = false;
		renderAll();
	}
});

renderAll();
if (!IS_PREVIEW) {
	callApi("/snapshot")
		.then((snap) => {
			if (snap && snap.clock) {
				state.snapshot = snap;
				renderAll();
			}
		})
		.catch(() => {});
}
</script>
</body>
</html>
`;
}
