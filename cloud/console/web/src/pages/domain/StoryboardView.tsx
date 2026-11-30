import { useEffect, useMemo, useState } from "react";
import type { registry } from "~telos/browser";
import { Card, Empty, Pill } from "../../ui.tsx";
import { classifyScenarioDiff, findRemovedScenarios } from "./diff-utils.ts";
import "./domain-review.css";

type StoryboardResponse = Awaited<ReturnType<typeof registry.getStoryboard>>;
export type ConsoleStoryboard = NonNullable<StoryboardResponse["storyboard"]>;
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

function compactVal(v: unknown, depth = 0): string {
	if (v === undefined) return "";
	if (v === null) return "null";
	if (typeof v === "string")
		return v.length > 42 ? `"${v.slice(0, 41)}…"` : `"${v}"`;
	if (typeof v === "number" || typeof v === "boolean") return String(v);
	if (Array.isArray(v)) {
		if (
			v.length > 0 &&
			v.length <= 4 &&
			v.every(
				(x) =>
					x === null ||
					typeof x === "string" ||
					typeof x === "number" ||
					typeof x === "boolean",
			)
		) {
			return `[${v
				.map((x) =>
					typeof x === "string"
						? x.length > 18
							? `"${x.slice(0, 17)}…"`
							: `"${x}"`
						: String(x),
				)
				.join(", ")}]`;
		}
		return `[${v.length} item${v.length === 1 ? "" : "s"}]`;
	}
	if (typeof v === "object") {
		const entries = Object.entries(v as Record<string, unknown>);
		if (entries.length === 0) return "{}";
		const parts = entries.slice(0, 4).map(([k, val]) => {
			if (typeof val === "string") {
				const clipped = val.length > 22 ? `${val.slice(0, 21)}…` : val;
				return `${k}: "${clipped}"`;
			}
			if (typeof val === "number" || typeof val === "boolean" || val === null) {
				return `${k}: ${String(val)}`;
			}
			if (Array.isArray(val)) return `${k}: [${val.length}]`;
			if (depth === 0 && entries.length <= 2 && typeof val === "object") {
				return `${k}: ${compactVal(val, 1)}`;
			}
			return `${k}: {…}`;
		});
		return `{ ${parts.join(", ")}${entries.length > 4 ? ", …" : ""} }`;
	}
	return String(v);
}

function tagFor(step: FlatStep): readonly [string, string] {
	if (step.kind === "command") return ["CMD", "cmd"];
	if (step.kind === "query") return ["QRY", "cmd"];
	if (step.kind === "job") return ["JOB", "bg"];
	if (step.kind === "transaction") {
		return ["TX", step.status === "rolled_back" ? "bad" : "ok"];
	}
	if (step.kind === "enqueue") {
		return [step.meta?.via === "outbox" ? "OUTBOX" : "ENQUEUE", "bg"];
	}
	if (step.kind === "port") return ["PORT", "ok"];
	return ["REPO", ""];
}

function statusPill(step: FlatStep) {
	const label =
		step.status.replace(/_/gu, " ").toUpperCase() +
		(step.error?.code ? `: ${step.error.code}` : "");
	const tone =
		step.status === "ok" || step.status === "committed" ? "ok" : "bad";
	return <Pill tone={tone}>{label}</Pill>;
}

function scenarioEndpoints(
	sc: ConsoleStoryboard["scenarios"][number],
): Set<string> {
	const set = new Set<string>();
	for (const s of sc.steps) {
		if (s.kind === "command" || s.kind === "query" || s.kind === "job") {
			set.add(s.target);
		}
	}
	return set;
}

export function StoryboardView({
	storyboard,
	baselineStoryboard,
	changedEndpoints = [],
	changedRepoMethods = [],
	filterEndpoint,
	defaultShowRepos = false,
	onClearFilterEndpoint,
	onInspectInGraph,
}: {
	readonly storyboard: ConsoleStoryboard;
	readonly baselineStoryboard?: ConsoleStoryboard | null;
	readonly changedEndpoints?: readonly string[];
	readonly changedRepoMethods?: readonly string[];
	readonly filterEndpoint?: string | null;
	readonly defaultShowRepos?: boolean;
	readonly onClearFilterEndpoint?: () => void;
	readonly onInspectInGraph?: ((nodeId: string) => void) | undefined;
}) {
	const changedSet = useMemo(
		() => new Set(changedEndpoints),
		[changedEndpoints],
	);
	const changedRepoMethodSet = useMemo(
		() => new Set(changedRepoMethods),
		[changedRepoMethods],
	);
	const [onlyPrRelevant, setOnlyPrRelevant] = useState(
		changedEndpoints.length > 0,
	);
	const [userToggledFilter, setUserToggledFilter] = useState(false);

	useEffect(() => {
		if (!userToggledFilter && changedEndpoints.length > 0) {
			setOnlyPrRelevant(true);
		}
	}, [changedEndpoints.length, userToggledFilter]);

	const annotated = useMemo(() => {
		return storyboard.scenarios
			.map((sc) => {
				const eps = scenarioEndpoints(sc);
				const matchedChanges = [...eps].filter((e) => changedSet.has(e));
				const kinds = new Set(sc.steps.map((s) => s.kind)).size;
				const diffInfo = classifyScenarioDiff(sc, baselineStoryboard);
				return {
					sc,
					eps,
					matchedChanges,
					diffState: diffInfo.state,
					changedStepIds: diffInfo.changedStepIds,
					richness: kinds * 10 + sc.steps.length,
				};
			})
			.sort((a, b) => {
				const aFresh = a.diffState !== "unchanged" ? 0 : 1;
				const bFresh = b.diffState !== "unchanged" ? 0 : 1;
				if (aFresh !== bFresh) return aFresh - bFresh;
				if (a.matchedChanges.length > 0 !== b.matchedChanges.length > 0) {
					return a.matchedChanges.length > 0 ? -1 : 1;
				}
				return b.richness - a.richness;
			});
	}, [storyboard.scenarios, baselineStoryboard, changedSet]);

	const prRelevantCount = annotated.filter(
		(a) => a.matchedChanges.length > 0 || a.diffState !== "unchanged",
	).length;

	const filtered = useMemo(() => {
		if (filterEndpoint) {
			return annotated.filter((a) => a.eps.has(filterEndpoint));
		}
		if (onlyPrRelevant && prRelevantCount > 0) {
			return annotated.filter(
				(a) => a.matchedChanges.length > 0 || a.diffState !== "unchanged",
			);
		}
		return annotated;
	}, [annotated, filterEndpoint, onlyPrRelevant, prRelevantCount]);

	const [selectedIdx, setSelectedIdx] = useState(0);
	const [showRepos, setShowRepos] = useState(defaultShowRepos);
	const [expandJson, setExpandJson] = useState(false);
	const [expandedIds, setExpandedIds] = useState<Set<number>>(() => new Set());

	useEffect(() => {
		if (defaultShowRepos) setShowRepos(true);
	}, [defaultShowRepos]);

	useEffect(() => {
		setSelectedIdx(0);
		setExpandedIds(new Set());
	}, [filterEndpoint, onlyPrRelevant]);

	const removedScenarios = useMemo(
		() => findRemovedScenarios(storyboard, baselineStoryboard),
		[storyboard, baselineStoryboard],
	);

	if (storyboard.scenarios.length === 0) {
		return (
			<Empty title="No recorded test scenarios">
				Run <code>telos test --storyboard</code> before deploying or in CI to
				capture end-to-end traces.
			</Empty>
		);
	}

	const current = filtered[selectedIdx] ?? filtered[0];
	if (!current) {
		return (
			<Card>
				<Empty title={`No storyboards exercised ${filterEndpoint ?? "this filter"}`}>
					{onClearFilterEndpoint && (
						<button
							type="button"
							className="domain-chip"
							onClick={onClearFilterEndpoint}
						>
							Show all {storyboard.scenarios.length} scenarios
						</button>
					)}
				</Empty>
			</Card>
		);
	}

	const { sc: scenario, matchedChanges, diffState, changedStepIds } = current;
	const roots = buildTree(scenario.steps);

	const actors = [
		...new Set(
			scenario.steps.flatMap((s) => {
				if (s.kind === "command" || s.kind === "query" || s.kind === "job") {
					const mod = s.target.split(".")[0];
					return mod ? [`module:${mod}`] : [];
				}
				if (s.kind === "transaction") return [`db:${s.target}`];
				if (s.kind === "enqueue")
					return [s.meta?.via === "outbox" ? "outbox" : "jobs"];
				if (s.kind === "port") return [`port:${s.target}`];
				return [];
			}),
		),
	];

	const toggleStep = (id: number) => {
		setExpandedIds((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};

	const renderPayload = (step: FlatStep) => {
		if (!expandJson && !expandedIds.has(step.id)) return null;
		const hasAny =
			step.input !== undefined ||
			step.output !== undefined ||
			step.error !== undefined;
		if (!hasAny) return null;
		return (
			<div className="domain-grid" style={{ marginTop: "0.5rem" }}>
				{step.input !== undefined && (
					<div className="domain-subcard">
						<h4>Input</h4>
						<pre className="domain-code">
							{JSON.stringify(step.input, null, 2)}
						</pre>
					</div>
				)}
				{step.output !== undefined && (
					<div className="domain-subcard">
						<h4>Output</h4>
						<pre className="domain-code">
							{JSON.stringify(step.output, null, 2)}
						</pre>
					</div>
				)}
				{step.error !== undefined && (
					<div className="domain-subcard">
						<h4>Error</h4>
						<pre className="domain-code">
							{JSON.stringify(step.error, null, 2)}
						</pre>
					</div>
				)}
			</div>
		);
	};

	const renderChild = (step: TreeStep) => {
		if (!showRepos && step.kind === "repository") return null;
		const [tagText, tagTone] = tagFor(step);
		const label = step.method ? `${step.target}.${step.method}` : step.target;
		const kids = step.children.filter(
			(c) => showRepos || c.kind !== "repository",
		);
		const isChangedRepoMethod =
			step.kind === "repository" && changedRepoMethodSet.has(label);
		const isChangedStep =
			diffState === "changed" && changedStepIds.has(step.id);
		return (
			<div
				key={step.id}
				className={`sb-child ${step.status}`}
				style={
					isChangedRepoMethod || isChangedStep
						? { borderColor: "var(--warn)" }
						: undefined
				}
			>
				<div
					className="sb-card-head"
					onClick={() => toggleStep(step.id)}
					onKeyDown={(e) => {
						if (e.key === "Enter" || e.key === " ") toggleStep(step.id);
					}}
					role="button"
					tabIndex={0}
				>
					<div className="domain-row">
						<span className={`sb-tag ${tagTone}`}>{tagText}</span>
						<span className="mono">
							<strong>{label}</strong>
						</span>
						{isChangedRepoMethod && <Pill tone="warn">edited in PR</Pill>}
						{isChangedStep && !isChangedRepoMethod && (
							<Pill tone="warn">changed step</Pill>
						)}
						{step.kind === "transaction" && step.meta?.idempotencyKey ? (
							<Pill>idem:{String(step.meta.idempotencyKey).slice(0, 12)}</Pill>
						) : null}
					</div>
					<div className="domain-row">
						{statusPill(step)}
						{step.durationMs > 0 && (
							<span className="small muted mono">{step.durationMs}ms</span>
						)}
					</div>
				</div>
				{(step.input !== undefined ||
					(step.output !== undefined && !step.error)) && (
					<div className="small muted mono" style={{ marginTop: "0.3rem" }}>
						{step.input !== undefined ? `in: ${compactVal(step.input)}` : ""}
						{step.input !== undefined &&
						step.output !== undefined &&
						!step.error
							? "  →  "
							: ""}
						{step.output !== undefined && !step.error
							? `out: ${compactVal(step.output)}`
							: ""}
					</div>
				)}
				{renderPayload(step)}
				{kids.length > 0 && (
					<div className="sb-children">{kids.map(renderChild)}</div>
				)}
			</div>
		);
	};

	let num = 0;
	return (
		<div className="domain-panel">
			{removedScenarios.length > 0 && (
				<div className="notice error">
					<strong>
						Removed from test suite in this PR ({removedScenarios.length}):
					</strong>{" "}
					{removedScenarios.map((s) => `${s.name} (${s.file})`).join(" · ")}
				</div>
			)}
			{(prRelevantCount > 0 || filterEndpoint) && (
				<div className="domain-bar">
					<div className="domain-seg">
						{filterEndpoint ? (
							<button
								type="button"
								className="domain-chip active"
								onClick={onClearFilterEndpoint}
							>
								Filtered: {filterEndpoint} ×
							</button>
						) : (
							<>
								<button
									type="button"
									className={`domain-chip${onlyPrRelevant ? " active" : ""}`}
									onClick={() => {
										setUserToggledFilter(true);
										setOnlyPrRelevant(true);
									}}
								>
									Covers PR changes ({prRelevantCount})
								</button>
								<button
									type="button"
									className={`domain-chip${!onlyPrRelevant ? " active" : ""}`}
									onClick={() => {
										setUserToggledFilter(true);
										setOnlyPrRelevant(false);
									}}
								>
									All scenarios ({storyboard.scenarios.length})
								</button>
							</>
						)}
					</div>
				</div>
			)}

			<div className="domain-bar">
				<span className="small muted">
					Scenarios ({filtered.length} shown)
				</span>
				<div className="domain-row">
					<button
						type="button"
						className={`domain-chip${showRepos ? " active" : ""}`}
						onClick={() => setShowRepos((v) => !v)}
					>
						{showRepos ? "✓ Repository calls" : "+ Repository calls"}
					</button>
					<button
						type="button"
						className={`domain-chip${expandJson ? " active" : ""}`}
						onClick={() => setExpandJson((v) => !v)}
					>
						Expand JSON
					</button>
				</div>
			</div>

			<div className="sb-scenario-list" role="listbox" aria-label="Recorded scenarios">
				{filtered.map((item, idx) => (
					<button
						key={`${item.sc.file}:${item.sc.name}:${idx}`}
						type="button"
						role="option"
						aria-selected={idx === selectedIdx}
						className={`sb-scenario-btn${idx === selectedIdx ? " active" : ""}`}
						onClick={() => {
							setSelectedIdx(idx);
							setExpandedIds(new Set());
						}}
					>
						<div className="domain-row">
							<span
								className={
									item.sc.status === "passed" ? "ok" : "bad"
								}
							>
								{item.sc.status === "passed" ? "✓" : "✗"}
							</span>
							<span>{item.sc.name}</span>
						</div>
						<div className="domain-row">
							{item.diffState === "new" && <Pill tone="ok">New in PR</Pill>}
							{item.diffState === "changed" && (
								<Pill tone="warn">Trace changed</Pill>
							)}
							{item.matchedChanges.slice(0, 2).map((ep) => (
								<Pill key={ep} tone="accent">
									{ep}
								</Pill>
							))}
						</div>
					</button>
				))}
			</div>

			<Card>
				<div className="domain-bar">
					<div>
						<h3>{scenario.name}</h3>
						<p className="small muted mono" style={{ marginTop: "0.2rem" }}>
							{scenario.file} · {scenario.durationMs}ms · click any step to
							inspect payloads
						</p>
					</div>
					<div className="domain-row">
						{diffState === "new" && <Pill tone="ok">New in PR</Pill>}
						{diffState === "changed" && <Pill tone="warn">Trace changed</Pill>}
						{matchedChanges.length > 0 && (
							<Pill tone="accent">Covers {matchedChanges.join(", ")}</Pill>
						)}
						<Pill tone={scenario.status === "passed" ? "ok" : "bad"}>
							{scenario.status.toUpperCase()}
						</Pill>
					</div>
				</div>

				{actors.length > 0 && (
					<div className="sb-actors">
						<span className="small muted">Involved:</span>
						{actors.map((a) => {
							const [kind, name] = a.includes(":") ? a.split(":") : [a, a];
							const label =
								kind === "db"
									? `DB:${name}`
									: kind === "port"
										? `Port:${name}`
										: name;
							const tone =
								kind === "port"
									? "ok"
									: kind === "outbox" || kind === "jobs"
										? "warn"
										: kind === "module"
											? "accent"
											: undefined;
							return (
								<Pill key={a} tone={tone}>
									{label}
								</Pill>
							);
						})}
					</div>
				)}

				<div className="sb-timeline">
					{roots.map((step) => {
						if (step.kind === "clock") {
							const delta = step.meta?.delta
								? `+${String(step.meta.delta)}`
								: "set";
							return (
								<div key={step.id} className="sb-clock-band">
									<strong>CLOCK {delta}</strong>
									<span className="muted">
										{String(step.meta?.from ?? "")} →{" "}
										{String(step.meta?.to ?? "")}
									</span>
								</div>
							);
						}
						num += 1;
						const [tagText, tagTone] = tagFor(step);
						const label = step.method
							? `${step.target}.${step.method}`
							: step.target;
						const kids = step.children.filter(
							(c) => showRepos || c.kind !== "repository",
						);
						const outSummary = step.error
							? `${step.error.code}${step.error.message ? ` — ${step.error.message}` : ""}`
							: step.output !== undefined
								? compactVal(step.output)
								: "void";
						return (
							<div key={step.id} className="sb-step-row">
								<div className="sb-step-num">{num}</div>
								<div
									className={`sb-card kind-${step.kind} status-${step.status}`}
								>
									<div className="domain-bar" style={{ gap: "0.35rem" }}>
										<div
											className="sb-card-head"
											style={{ flex: "1 1 auto" }}
											onClick={() => toggleStep(step.id)}
											onKeyDown={(e) => {
												if (e.key === "Enter" || e.key === " ")
													toggleStep(step.id);
											}}
											role="button"
											tabIndex={0}
										>
											<div className="domain-row">
												<span className={`sb-tag ${tagTone}`}>{tagText}</span>
												<span className="mono">
													<strong>{label}</strong>
												</span>
												{changedSet.has(step.target) && (
													<Pill tone="warn">affected by PR</Pill>
												)}
												{diffState === "changed" &&
													changedStepIds.has(step.id) && (
														<Pill tone="warn">changed step</Pill>
													)}
											</div>
											<div className="domain-row">
												{statusPill(step)}
												<span className="small muted mono">
													{step.durationMs}ms
												</span>
											</div>
										</div>
										{onInspectInGraph &&
											(step.kind === "command" ||
												step.kind === "query" ||
												step.kind === "job") && (
												<button
													type="button"
													className="domain-chip"
													style={{ padding: "0.15rem 0.45rem", fontSize: "0.74rem" }}
													onClick={() => onInspectInGraph(`ep:${step.target}`)}
												>
													Graph →
												</button>
											)}
									</div>
									<div
										className="small muted mono"
										style={{ marginTop: "0.3rem" }}
									>
										{step.input !== undefined ? compactVal(step.input) : ""}{" "}
										<strong>→</strong> {outSummary}
									</div>
									{renderPayload(step)}
									{kids.length > 0 && (
										<div className="sb-children">{kids.map(renderChild)}</div>
									)}
								</div>
							</div>
						);
					})}
				</div>
			</Card>
		</div>
	);
}
