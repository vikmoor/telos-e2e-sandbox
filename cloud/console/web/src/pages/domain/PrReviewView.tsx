import { useEffect, useMemo, useState } from "react";
import { Card, Pill } from "../../ui.tsx";
import { ChangeDiffBlock } from "./ChangeDiffBlock.tsx";
import type {
	ConsoleDomainDiff,
	ConsoleDomainModel,
} from "./DomainGraphView.tsx";
import {
	type AppliedMigrationSummary,
	buildDependencyReviewQueue,
	type CallerProofItem,
	changeFieldLabel,
	cleanTargetName,
	type DiffChange,
	findRemovedScenarios,
	type GitHubContext,
	githubFileUrl,
	type ProofVerdict,
	type PullRequestFile,
	type ResourceChange,
	type ReviewUnit,
} from "./diff-utils.ts";
import { InlineStoryboardTrace } from "./InlineStoryboardTrace.tsx";
import type { ConsoleStoryboard } from "./StoryboardView.tsx";
import "./domain-review.css";

function statusPill(verdict: ProofVerdict, labelOverride?: string) {
	switch (verdict) {
		case "failing":
			return <Pill tone="bad">{labelOverride ?? "Failing"}</Pill>;
		case "unproven":
			return <Pill tone="bad">{labelOverride ?? "Untested"}</Pill>;
		case "regression_only":
			return <Pill tone="warn">{labelOverride ?? "No new test"}</Pill>;
		case "proven":
			return <Pill tone="ok">{labelOverride ?? "Verified"}</Pill>;
		case "loading":
			return <Pill>Loading…</Pill>;
		case "no_storyboards":
			return <Pill>No traces</Pill>;
	}
}

function normalizeRepoPath(
	file: string,
	directory: string | undefined,
): string {
	const cleanDir =
		directory && directory !== "." ? directory.replace(/^\/+|\/+$/gu, "") : "";
	const cleanFile = file.replace(/^\/+/u, "");
	if (!cleanDir) return cleanFile;
	return cleanFile.startsWith(`${cleanDir}/`)
		? cleanFile
		: `${cleanDir}/${cleanFile}`;
}

function needsAttention(verdict: ProofVerdict): boolean {
	return (
		verdict === "failing" ||
		verdict === "unproven" ||
		verdict === "regression_only"
	);
}

function subChangeHeading(unit: ReviewUnit, change: DiffChange): string {
	const target = cleanTargetName(change.target);
	if (change.category === "infrastructure" && change.field?.startsWith("method:")) {
		const method = change.field.slice("method:".length);
		if (unit.title === `${target}.${method}`) {
			if (change.kind === "added") return "Added method";
			if (change.kind === "removed") return "Removed method";
			return "Implementation";
		}
		return `${target}.${method}`;
	}
	const fieldLabel = changeFieldLabel(change);
	if (target === unit.title) return fieldLabel;
	if (
		change.category === "domain" ||
		change.category === "infrastructure" ||
		change.category === "port"
	) {
		return `${target} · ${fieldLabel}`;
	}
	return fieldLabel;
}

function CallerChecklist({
	callers,
	unitVerdict,
	showReposByDefault,
	reviewedIds,
	onJumpToUnit,
}: {
	readonly callers: readonly CallerProofItem[];
	readonly unitVerdict: ProofVerdict;
	readonly showReposByDefault: boolean;
	readonly reviewedIds: ReadonlySet<string>;
	readonly onJumpToUnit: (unitId: string) => void;
}) {
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => {
		const initial = new Set<string>();
		if (callers.length === 1 && callers[0]) initial.add(callers[0].address);
		for (const c of callers) {
			if (c.proof.verdict === "failing") initial.add(c.address);
		}
		return initial;
	});

	const toggle = (addr: string) => {
		setExpanded((prev) => {
			const next = new Set(prev);
			if (next.has(addr)) next.delete(addr);
			else next.add(addr);
			return next;
		});
	};

	return (
		<div className="caller-checklist">
			{callers.map((caller) => {
				const isOpen = expanded.has(caller.address);
				const isBaselineOnly =
					caller.proof.verdict === "proven" &&
					caller.proof.newOrChangedCount === 0;
				const effectiveVerdict: ProofVerdict =
					isBaselineOnly && unitVerdict === "regression_only"
						? "regression_only"
						: caller.proof.verdict;
				const hasTraces = caller.proof.witnesses.length > 0;
				const editedReviewed =
					caller.editedInUnitId !== undefined &&
					reviewedIds.has(caller.editedInUnitId);

				const callerBadge =
					effectiveVerdict === "proven" && isBaselineOnly ? (
						<Pill>Baseline only</Pill>
					) : (
						statusPill(effectiveVerdict)
					);

				return (
					<div
						key={caller.address}
						className={`caller-row verdict-${effectiveVerdict}`}
					>
						<div className="caller-row-head">
							<div className="domain-row">
								<span className="mono small">
									<strong>{caller.address}</strong>
								</span>
								{caller.relationship === "enqueues" && (
									<span className="small muted">enqueues</span>
								)}
								{caller.editedInUnitId && caller.editedInStep && (
									<button
										type="button"
										className={`dep-chip${editedReviewed ? " done" : ""}`}
										onClick={() => {
											if (caller.editedInUnitId)
												onJumpToUnit(caller.editedInUnitId);
										}}
									>
										{editedReviewed ? "✓ " : ""}Edited in #{caller.editedInStep}{" "}
										→
									</button>
								)}
							</div>
							<div className="domain-row">
								{callerBadge}
								{hasTraces && (
									<button
										type="button"
										className="domain-chip"
										onClick={() => toggle(caller.address)}
									>
										{isOpen ? "Hide" : "Show"} {caller.proof.witnesses.length}{" "}
										test{caller.proof.witnesses.length === 1 ? "" : "s"}
									</button>
								)}
							</div>
						</div>

						{caller.proof.gapNote && (
							<div className="caller-row-body">
								<p className="small proof-gap-note">{caller.proof.gapNote}</p>
							</div>
						)}

						{isOpen && hasTraces && (
							<div className="caller-row-body">
								<InlineStoryboardTrace
									witnesses={caller.proof.witnesses}
									showReposByDefault={showReposByDefault}
								/>
							</div>
						)}
					</div>
				);
			})}
		</div>
	);
}

export type PrReviewSummary = {
	readonly totalSteps: number;
	readonly reviewedSteps: number;
	readonly failingCount: number;
	readonly unprovenCount: number;
	readonly attentionCount: number;
	readonly removedTestsCount: number;
};

export function PrReviewView({
	model,
	diff,
	storyboard,
	storyboardLoading = false,
	baselineStoryboard,
	changedFiles = [],
	resourceChanges = [],
	appliedMigrations = [],
	sharedDatabaseNames,
	github,
	reviewedIds: controlledReviewedIds,
	onChangeReviewedIds,
	selectedUnitId: controlledSelectedUnitId,
	onSelectUnitId,
	filterMode: controlledFilterMode,
	onChangeFilterMode,
	onReviewSummary,
	onOpenAllTests,
	onOpenInfrastructure,
}: {
	readonly model: ConsoleDomainModel;
	readonly diff: ConsoleDomainDiff | null;
	readonly storyboard: ConsoleStoryboard | null;
	readonly storyboardLoading?: boolean;
	readonly baselineStoryboard?: ConsoleStoryboard | null;
	readonly changedFiles?: readonly PullRequestFile[];
	readonly resourceChanges?: readonly ResourceChange[];
	readonly appliedMigrations?: readonly AppliedMigrationSummary[];
	readonly sharedDatabaseNames?: ReadonlySet<string> | undefined;
	readonly github?: GitHubContext | undefined;
	readonly reviewedIds?: ReadonlySet<string> | undefined;
	readonly onChangeReviewedIds?:
		| ((
				updater:
					| ReadonlySet<string>
					| ((prev: ReadonlySet<string>) => ReadonlySet<string>),
		  ) => void)
		| undefined;
	readonly selectedUnitId?: string | null | undefined;
	readonly onSelectUnitId?: ((id: string | null) => void) | undefined;
	readonly filterMode?: "all" | "gaps" | undefined;
	readonly onChangeFilterMode?: ((mode: "all" | "gaps") => void) | undefined;
	readonly onReviewSummary?: ((summary: PrReviewSummary) => void) | undefined;
	readonly onOpenAllTests: (endpoint?: string) => void;
	readonly onOpenInfrastructure?: (() => void) | undefined;
}) {
	const [localSelectedUnitId, setLocalSelectedUnitId] = useState<string | null>(
		null,
	);
	const [localFilterMode, setLocalFilterMode] = useState<"all" | "gaps">("all");
	const [localReviewedIds, setLocalReviewedIds] = useState<ReadonlySet<string>>(
		() => new Set(),
	);

	const selectedUnitId =
		controlledSelectedUnitId !== undefined
			? controlledSelectedUnitId
			: localSelectedUnitId;
	const setSelectedUnitId = onSelectUnitId ?? setLocalSelectedUnitId;
	const filterMode = controlledFilterMode ?? localFilterMode;
	const setFilterMode = onChangeFilterMode ?? setLocalFilterMode;
	const reviewedIds = controlledReviewedIds ?? localReviewedIds;
	const setReviewedIds = onChangeReviewedIds ?? setLocalReviewedIds;

	const units = useMemo(
		() =>
			buildDependencyReviewQueue({
				model,
				diff,
				storyboard,
				storyboardLoading,
				baselineStoryboard,
				appliedMigrations,
				sharedDatabaseNames,
			}),
		[
			model,
			diff,
			storyboard,
			storyboardLoading,
			baselineStoryboard,
			appliedMigrations,
			sharedDatabaseNames,
		],
	);

	const removedScenarios = useMemo(
		() => findRemovedScenarios(storyboard, baselineStoryboard),
		[storyboard, baselineStoryboard],
	);

	// Files outside the modeled diff — exclude test files already traced in storyboards
	// and migration SQL files already rendered inside database steps.
	const unmodeledFiles = useMemo(() => {
		if (changedFiles.length === 0) return [] as PullRequestFile[];
		const accounted = new Set<string>();
		for (const c of diff?.changes ?? []) {
			if (c.file) accounted.add(normalizeRepoPath(c.file, github?.directory));
		}
		for (const sc of storyboard?.scenarios ?? []) {
			if (sc.file) accounted.add(normalizeRepoPath(sc.file, github?.directory));
		}
		const migrationNames = new Set(units.flatMap((u) => u.addedMigrations));
		return changedFiles.filter((f) => {
			const clean = f.filename.replace(/^\/+/u, "");
			if (accounted.has(clean)) return false;
			const base = clean.split("/").pop() ?? "";
			if (base && migrationNames.has(base)) return false;
			return true;
		});
	}, [changedFiles, diff, storyboard, units, github?.directory]);

	const introducedBoundaries = diff?.introducedContractBoundaries ?? [];
	const compatWarnings = model.compatibility ?? [];

	const attentionUnits = useMemo(
		() => units.filter((u) => needsAttention(u.verdict)),
		[units],
	);
	const visibleUnits =
		filterMode === "gaps" && attentionUnits.length > 0 ? attentionUnits : units;

	const activeIndex = useMemo(() => {
		if (visibleUnits.length === 0) return -1;
		const idx = visibleUnits.findIndex((u) => u.id === selectedUnitId);
		return idx >= 0 ? idx : 0;
	}, [visibleUnits, selectedUnitId]);
	const activeUnit = activeIndex >= 0 ? visibleUnits[activeIndex] : undefined;

	const jumpToUnit = (unitId: string) => {
		if (filterMode === "gaps" && !visibleUnits.some((u) => u.id === unitId)) {
			setFilterMode("all");
		}
		setSelectedUnitId(unitId);
	};

	const toggleReviewed = (id: string) => {
		setReviewedIds((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};

	const markReviewedAndAdvance = (unit: ReviewUnit) => {
		const nextReviewed = new Set(reviewedIds);
		nextReviewed.add(unit.id);
		setReviewedIds(nextReviewed);
		if (visibleUnits.length > 1) {
			const nextUnreviewed =
				visibleUnits.find(
					(u, i) => i > activeIndex && !nextReviewed.has(u.id),
				) ?? visibleUnits.find((u) => !nextReviewed.has(u.id));
			if (nextUnreviewed && nextUnreviewed.id !== unit.id) {
				setSelectedUnitId(nextUnreviewed.id);
			}
		}
	};

	const totalTrackable = units.length;
	const reviewedCount = units.filter((u) => reviewedIds.has(u.id)).length;

	useEffect(() => {
		if (!onReviewSummary) return;
		onReviewSummary({
			totalSteps: units.length,
			reviewedSteps: reviewedCount,
			failingCount: units.filter((u) => u.verdict === "failing").length,
			unprovenCount: units.filter((u) => u.verdict === "unproven").length,
			attentionCount: attentionUnits.length,
			removedTestsCount: removedScenarios.length,
		});
	}, [
		onReviewSummary,
		units,
		reviewedCount,
		attentionUnits.length,
		removedScenarios.length,
	]);

	const renderFocusedUnit = (unit: ReviewUnit) => {
		const isReviewed = reviewedIds.has(unit.id);
		const isBreaking = unit.changes.some((c) => c.risk === "breaking");
		const hasPrev = activeIndex > 0;
		const hasNext = activeIndex < visibleUnits.length - 1;

		// Only show downstream hops that aren't already listed as `Depends on` prerequisites.
		const depTitles = new Set(unit.dependsOn.map((d) => d.title));
		const extraHops = unit.downstreamChain.filter((hop) => {
			const target = hop.replace(/^(outbox|calls|port):\s*/u, "");
			return !depTitles.has(target);
		});

		const proofTitle =
			unit.kind === "use_case"
				? "Test coverage"
				: unit.kind === "foundation" && unit.hasMigrationEdit
					? "Preview database"
					: "Caller coverage";

		const showFooterAllTestsLink =
			(unit.ownProof && unit.ownProof.witnesses.length > 0) ||
			unit.impactedCallers.some((c) => c.proof.witnesses.length > 0);

		return (
			<div
				key={unit.id}
				id={`review-card-${unit.id}`}
				className={`change-card ring-${unit.primaryLayer}`}
			>
				{/* Compact 4-element card header */}
				<div className="domain-bar">
					<div className="domain-row">
						<span className="mono">
							<strong>{unit.title}</strong>
						</span>
						<span className="small muted">{unit.typeLabel}</span>
						{unit.subtitle && (
							<span className="small muted mono">{unit.subtitle}</span>
						)}
						{statusPill(unit.verdict, unit.statusLabel)}
						{isBreaking && <Pill tone="bad">Breaking</Pill>}
					</div>
					<div className="domain-row">
						{visibleUnits.length > 1 && (
							<>
								<button
									type="button"
									className="domain-chip"
									disabled={!hasPrev}
									aria-label="Previous change"
									onClick={() => {
										const prev = visibleUnits[activeIndex - 1];
										if (prev) setSelectedUnitId(prev.id);
									}}
								>
									←
								</button>
								<button
									type="button"
									className="domain-chip"
									disabled={!hasNext}
									aria-label="Next change"
									onClick={() => {
										const next = visibleUnits[activeIndex + 1];
										if (next) setSelectedUnitId(next.id);
									}}
								>
									→
								</button>
							</>
						)}
						{!isReviewed && visibleUnits.length > 1 ? (
							<button
								type="button"
								className="reviewed-toggle"
								onClick={() => markReviewedAndAdvance(unit)}
							>
								✓ Reviewed &amp; next →
							</button>
						) : (
							<button
								type="button"
								className={`reviewed-toggle${isReviewed ? " checked" : ""}`}
								onClick={() => toggleReviewed(unit.id)}
							>
								{isReviewed ? "✓ Reviewed" : "Mark reviewed"}
							</button>
						)}
					</div>
				</div>

				{/* Non-redundant dependency / runtime context strip */}
				{(unit.dependsOn.length > 0 || extraHops.length > 0) && (
					<div className="causal-chain small">
						<div className="domain-row" style={{ gap: "0.65rem" }}>
							{unit.dependsOn.length > 0 && (
								<span className="domain-row">
									<span className="muted">Depends on:</span>
									{unit.dependsOn.map((dep) => {
										const depDone = reviewedIds.has(dep.id);
										return (
											<button
												key={dep.id}
												type="button"
												className={`dep-chip${depDone ? " done" : ""}`}
												onClick={() => jumpToUnit(dep.id)}
											>
												{depDone ? "✓ " : ""}#{dep.stepNumber} {dep.title}
											</button>
										);
									})}
								</span>
							)}
							{extraHops.length > 0 && (
								<span className="muted">
									Triggers:{" "}
									<span className="mono">{extraHops.join(" → ")}</span>
								</span>
							)}
						</div>
					</div>
				)}

				{/* Code diffs shown once */}
				<div className="change-sublist">
					{unit.changes.map((change, idx) => {
						const isDocs = change.risk === "docs";
						const fileUrl = githubFileUrl(github, change.file, change.line, {
							removed: change.kind === "removed",
						});
						const heading = subChangeHeading(unit, change);
						const hasDiffBody =
							change.before !== undefined || change.after !== undefined;
						return (
							<div
								key={`${change.target}:${change.field ?? idx}:${idx}`}
								className="change-item"
							>
								<div className="domain-bar">
									<div className="domain-row">
										<strong className="small">{heading}</strong>
										{!hasDiffBody && (
											<span className="small muted">— {change.summary}</span>
										)}
									</div>
									{fileUrl && change.file && (
										<a
											className="small muted mono"
											href={fileUrl}
											target="_blank"
											rel="noreferrer"
										>
											{change.file}
											{change.line ? `:${change.line}` : ""} ↗
										</a>
									)}
								</div>
								<ChangeDiffBlock change={change} defaultCollapsed={isDocs} />
							</div>
						);
					})}
				</div>

				{/* Clean, honest coverage footer */}
				<div className={`proof-footer verdict-${unit.verdict}`}>
					<div className="domain-bar">
						<span className="small">
							<strong>{proofTitle}</strong>
						</span>
						<div className="domain-row" style={{ gap: "0.65rem" }}>
							<span className="small muted">{unit.verdictDetail}</span>
							{showFooterAllTestsLink && (
								<button
									type="button"
									className="domain-link-btn"
									onClick={() => onOpenAllTests(unit.endpointAddress)}
								>
									All tests →
								</button>
							)}
						</div>
					</div>

					{/* Use case: own test traces */}
					{unit.kind === "use_case" && unit.ownProof && (
						<>
							{unit.ownProof.gapNote && (
								<p className="small proof-gap-note">{unit.ownProof.gapNote}</p>
							)}
							<InlineStoryboardTrace
								witnesses={unit.ownProof.witnesses}
								showReposByDefault={unit.hasRepoEdit}
							/>
						</>
					)}

					{/* Callers checklist (for shared/standalone deps AND endpoints with upstream callers) */}
					{unit.impactedCallers.length > 0 && (
						<div style={{ marginTop: unit.kind === "use_case" ? "0.35rem" : 0 }}>
							{unit.kind === "use_case" && (
								<div
									className="small muted"
									style={{ marginBottom: "0.25rem" }}
								>
									<strong>Callers ({unit.impactedCallers.length})</strong>
								</div>
							)}
							{unit.kind !== "use_case" && unit.verdict === "regression_only" && (
								<p
									className="small proof-gap-note"
									style={{ marginBottom: "0.3rem" }}
								>
									Behavior changed in <code>{unit.title}</code>, but all
									witnessing tests are unchanged from baseline.
								</p>
							)}
							<CallerChecklist
								key={unit.id}
								callers={unit.impactedCallers}
								unitVerdict={unit.verdict}
								showReposByDefault={unit.hasRepoEdit}
								reviewedIds={reviewedIds}
								onJumpToUnit={jumpToUnit}
							/>
						</div>
					)}

					{/* Migration warning only if NOT yet applied */}
					{unit.kind === "foundation" &&
						unit.hasMigrationEdit &&
						unit.addedMigrations.length > 0 &&
						unit.appliedMigrationsOnPreview.length <
							unit.addedMigrations.length && (
							<p className="small proof-gap-note">
								Migration{" "}
								<code>
									{unit.addedMigrations
										.filter(
											(m) => !unit.appliedMigrationsOnPreview.includes(m),
										)
										.join(", ")}
								</code>{" "}
								has not been applied on this preview database.
							</p>
						)}
				</div>
			</div>
		);
	};

	return (
		<div className="domain-panel">
			{/* PR-level warnings — shown ONLY when non-zero */}
			{removedScenarios.length > 0 && (
				<div className="notice error">
					<strong>
						{removedScenarios.length} test
						{removedScenarios.length === 1 ? "" : "s"} removed in this PR:
					</strong>{" "}
					{removedScenarios.map((s) => s.name).join(" · ")}
				</div>
			)}

			{introducedBoundaries.length > 0 && (
				<div className="notice">
					<strong>
						{introducedBoundaries.length} boundary warning
						{introducedBoundaries.length === 1 ? "" : "s"}:
					</strong>{" "}
					{introducedBoundaries
						.map((b) => `${b.address} (${b.typeName})`)
						.join(" · ")}
				</div>
			)}

			{compatWarnings.length > 0 && (
				<div className="notice">
					<strong>
						{compatWarnings.length} wire compatibility warning
						{compatWarnings.length === 1 ? "" : "s"}:
					</strong>{" "}
					{compatWarnings
						.map((w) =>
							typeof w === "string"
								? w
								: `${"address" in w ? `${w.address}: ` : ""}${"message" in w ? w.message : JSON.stringify(w)}`,
						)
						.join(" · ")}
				</div>
			)}

			{/* High-signal 1-line callout when a PR provisions/modifies infrastructure */}
			{resourceChanges.length > 0 && (
				<div className="notice">
					<div className="domain-bar">
						<span>
							<strong>Infrastructure changes:</strong>{" "}
							<span className="mono small">
								{resourceChanges.map((rc) => rc.path).join(" · ")}
							</span>
						</span>
						{onOpenInfrastructure && (
							<button
								type="button"
								className="domain-link-btn"
								onClick={onOpenInfrastructure}
							>
								Review infrastructure ({resourceChanges.length}) →
							</button>
						)}
					</div>
				</div>
			)}

			{/* Step list — only rendered for 2+ step PRs so 1-step PRs jump straight to the diff */}
			{diff && units.length > 1 && (
				<>
					<div className="domain-bar">
						<span className="small muted">
							{reviewedCount}/{totalTrackable} reviewed
						</span>
						{attentionUnits.length > 0 &&
							attentionUnits.length < units.length && (
								<div
									className="domain-seg"
									role="group"
									aria-label="Filter changes"
								>
									<button
										type="button"
										className={`domain-chip${filterMode === "all" ? " active" : ""}`}
										onClick={() => setFilterMode("all")}
									>
										All ({units.length})
									</button>
									<button
										type="button"
										className={`domain-chip${filterMode === "gaps" ? " active" : ""}`}
										onClick={() => setFilterMode("gaps")}
									>
										Needs attention ({attentionUnits.length})
									</button>
								</div>
							)}
					</div>
					<Card flush>
						<table className="impact-ledger">
							<thead>
								<tr>
									<th>Change</th>
									<th>Coverage</th>
									<th>Status</th>
								</tr>
							</thead>
							<tbody>
								{visibleUnits.map((unit) => {
									const isSelected = activeUnit?.id === unit.id;
									const isDone = reviewedIds.has(unit.id);
									return (
										<tr
											key={`queue:${unit.id}`}
											className={`ledger-row${isSelected ? " active" : ""}${isDone ? " done" : ""}`}
											onClick={() => setSelectedUnitId(unit.id)}
										>
											<td>
												<div className="domain-row">
													<span className="step-badge">
														{isDone ? "✓" : unit.stepNumber}
													</span>
													<div>
														<div className="domain-row">
															<span className="mono">
																<strong>{unit.title}</strong>
															</span>
															<span className="small muted">
																{unit.typeLabel}
															</span>
														</div>
														{unit.subtitle && (
															<div className="small muted mono">
																{unit.subtitle}
															</div>
														)}
													</div>
												</div>
											</td>
											<td className="small muted">{unit.verdictDetail}</td>
											<td>{statusPill(unit.verdict, unit.statusLabel)}</td>
										</tr>
									);
								})}
							</tbody>
						</table>
					</Card>
				</>
			)}

			{/* Focused Change Card */}
			{!diff ? (
				<Card>
					<p className="small muted">
						No baseline domain model is recorded for the target environment yet,
						so a PR diff cannot be computed.
					</p>
				</Card>
			) : activeUnit ? (
				renderFocusedUnit(activeUnit)
			) : (
				<Card>
					<p className="small muted">No modeled changes in this PR.</p>
				</Card>
			)}

			{/* Other PR files outside the model — only rendered when there are files to check */}
			{unmodeledFiles.length > 0 && (
				<div className="completeness-box has-unmodeled">
					<div className="domain-bar">
						<div>
							<strong>Other PR files:</strong> {unmodeledFiles.length} file
							{unmodeledFiles.length === 1 ? "" : "s"} outside the model
						</div>
						{github && (
							<a
								className="small"
								href={`${github.pullUrl}/files`}
								target="_blank"
								rel="noreferrer"
							>
								All {changedFiles.length} files on GitHub ↗
							</a>
						)}
					</div>
					<ul className="completeness-list">
						{unmodeledFiles.map((f) => {
							const url = githubFileUrl(github, f.filename, undefined, {
								removed: f.status === "removed",
								alreadyRepoRelative: true,
							});
							return (
								<li key={f.filename}>
									<div className="domain-row">
										<Pill
											tone={
												f.status === "removed"
													? "bad"
													: f.status === "added"
														? "ok"
														: undefined
											}
										>
											{f.status}
										</Pill>
										<span className="mono small">{f.filename}</span>
										<span className="small muted mono">
											<span className="ok">+{f.additions}</span>{" "}
											<span className="bad">−{f.deletions}</span>
										</span>
									</div>
									{url && (
										<a
											className="small"
											href={url}
											target="_blank"
											rel="noreferrer"
										>
											View on GitHub ↗
										</a>
									)}
								</li>
							);
						})}
					</ul>
				</div>
			)}
		</div>
	);
}
