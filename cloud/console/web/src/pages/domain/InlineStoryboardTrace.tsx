import { useState } from "react";
import { Pill } from "../../ui.tsx";
import type { ScenarioWitness } from "./diff-utils.ts";
import type { ConsoleStoryboard } from "./StoryboardView.tsx";

type FlatStep = ConsoleStoryboard["scenarios"][number]["steps"][number];
type TreeStep = FlatStep & { readonly children: TreeStep[] };

function buildTree(steps: readonly FlatStep[]): TreeStep[] {
	const map = new Map<number, TreeStep>();
	const roots: TreeStep[] = [];
	for (const step of steps) {
		map.set(step.id, { ...step, children: [] });
	}
	for (const step of steps) {
		const node = map.get(step.id);
		if (!node) continue;
		if (step.parentId !== null && map.has(step.parentId)) {
			map.get(step.parentId)?.children.push(node);
		} else {
			roots.push(node);
		}
	}
	return roots;
}

function compactArg(v: unknown): string {
	if (v === undefined) return "";
	if (v === null) return "null";
	if (typeof v === "string")
		return v.length > 28 ? `"${v.slice(0, 27)}…"` : `"${v}"`;
	if (typeof v === "number" || typeof v === "boolean") return String(v);
	if (Array.isArray(v)) {
		if (
			v.length > 0 &&
			v.length <= 3 &&
			v.every(
				(x) =>
					x === null ||
					typeof x === "string" ||
					typeof x === "number" ||
					typeof x === "boolean",
			)
		) {
			return `[${v.map(compactArg).join(", ")}]`;
		}
		return `[${v.length} items]`;
	}
	if (typeof v === "object") {
		const entries = Object.entries(v as Record<string, unknown>);
		if (entries.length === 0) return "{}";
		const parts = entries
			.slice(0, 3)
			.map(([k, val]) => `${k}: ${compactArg(val)}`);
		return `{ ${parts.join(", ")}${entries.length > 3 ? ", …" : ""} }`;
	}
	return String(v);
}

function stepTag(step: FlatStep): readonly [string, string] {
	if (step.kind === "command") return ["CMD", "cmd"];
	if (step.kind === "query") return ["QRY", "cmd"];
	if (step.kind === "job") return ["JOB", "bg"];
	if (step.kind === "transaction")
		return ["TX", step.status === "rolled_back" ? "bad" : "ok"];
	if (step.kind === "enqueue")
		return [step.meta?.via === "outbox" ? "OUTBOX" : "ENQUEUE", "bg"];
	if (step.kind === "port") return ["PORT", "ok"];
	return ["REPO", ""];
}

/**
 * Compact inline scenario list rendered inside a change card's test coverage section.
 * Auto-expands the first failing trace; clicking any scenario expands its trace in place.
 */
export function InlineStoryboardTrace({
	witnesses,
	showReposByDefault = false,
	onOpenAllTests,
}: {
	readonly witnesses: readonly ScenarioWitness[];
	readonly showReposByDefault?: boolean;
	readonly onOpenAllTests?: (() => void) | undefined;
}) {
	const [openIdx, setOpenIdx] = useState<number | null>(() => {
		const failIdx = witnesses.findIndex((w) => w.scenario.status === "failed");
		return failIdx >= 0 ? failIdx : null;
	});
	const [showAll, setShowAll] = useState(false);

	if (witnesses.length === 0) return null;

	const visible = showAll ? witnesses : witnesses.slice(0, 4);

	const renderStep = (
		step: TreeStep,
		witnessStepIds: ReadonlySet<number>,
		showRepos: boolean,
	) => {
		if (!showRepos && step.kind === "repository" && !witnessStepIds.has(step.id))
			return null;
		const [tagText, tagTone] = stepTag(step);
		const label = step.method ? `${step.target}.${step.method}` : step.target;
		const isWitness = witnessStepIds.has(step.id);
		const kids = step.children.filter(
			(c) => showRepos || c.kind !== "repository" || witnessStepIds.has(c.id),
		);
		const outText = step.error
			? `${step.error.code}${step.error.message ? ` — ${step.error.message}` : ""}`
			: step.output !== undefined
				? compactArg(step.output)
				: "";
		return (
			<div
				key={step.id}
				className={`inline-step${isWitness ? " witness" : ""}${step.status === "rolled_back" || step.status === "rejected" || step.status === "failed" ? " failed" : ""}`}
			>
				<div className="domain-bar" style={{ gap: "0.35rem" }}>
					<div className="domain-row">
						<span className={`sb-tag ${tagTone}`}>{tagText}</span>
						<span className="mono small">
							<strong>{label}</strong>
						</span>
						{step.kind === "transaction" && step.meta?.idempotencyKey ? (
							<Pill tone="accent">idempotent</Pill>
						) : null}
					</div>
					<Pill
						tone={
							step.status === "ok" || step.status === "committed" ? "ok" : "bad"
						}
					>
						{step.status.replace(/_/gu, " ")}
						{step.error?.code ? `: ${step.error.code}` : ""}
					</Pill>
				</div>
				{(step.input !== undefined || outText) && (
					<div className="small muted mono" style={{ marginTop: "0.15rem" }}>
						{step.input !== undefined ? compactArg(step.input) : ""}
						{step.input !== undefined && outText ? " → " : ""}
						{outText}
					</div>
				)}
				{kids.length > 0 && (
					<div className="inline-step-kids">
						{kids.map((k) => renderStep(k, witnessStepIds, showRepos))}
					</div>
				)}
			</div>
		);
	};

	return (
		<div className="inline-witness-list">
			{visible.map((w, idx) => {
				const isOpen = openIdx === idx;
				const roots = isOpen ? buildTree(w.scenario.steps) : [];
				return (
					<div
						key={`${w.scenario.file}:${w.scenario.name}`}
						className="inline-witness-row"
					>
						<button
							type="button"
							className={`inline-witness-btn${isOpen ? " open" : ""}`}
							onClick={() => setOpenIdx((cur) => (cur === idx ? null : idx))}
						>
							<div className="domain-row">
								<span className={w.scenario.status === "passed" ? "ok" : "bad"}>
									{w.scenario.status === "passed" ? "✓" : "✗"}
								</span>
								<span>{w.scenario.name}</span>
							</div>
							<div className="domain-row">
								{w.diffState === "new" && <Pill tone="ok">New</Pill>}
								{w.diffState === "changed" && <Pill tone="warn">Changed</Pill>}
								<span className="small muted">
									{isOpen ? "Hide ▴" : "Trace ▾"}
								</span>
							</div>
						</button>
						{isOpen && (
							<div className="inline-trace-body">
								<div
									className="small muted mono"
									style={{ marginBottom: "0.35rem" }}
								>
									{w.scenario.file} · {w.scenario.durationMs}ms
								</div>
								<div className="inline-step-list">
									{roots.map((step) =>
										renderStep(step, w.witnessStepIds, showReposByDefault),
									)}
								</div>
							</div>
						)}
					</div>
				);
			})}
			{(witnesses.length > 4 || onOpenAllTests) && (
				<div className="domain-bar" style={{ marginTop: "0.2rem" }}>
					<div>
						{witnesses.length > 4 && (
							<button
								type="button"
								className="domain-link-btn"
								onClick={() => setShowAll((v) => !v)}
							>
								{showAll
									? "Show fewer"
									: `Show all ${witnesses.length} tests`}
							</button>
						)}
					</div>
					{onOpenAllTests && (
						<button
							type="button"
							className="domain-link-btn"
							onClick={onOpenAllTests}
						>
							Open in All tests →
						</button>
					)}
				</div>
			)}
		</div>
	);
}
