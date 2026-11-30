import { type ReactNode, useEffect, useMemo, useState } from "react";
import { registry } from "~telos/browser";
import { Card, Empty, Pill, Show, useLoad } from "../../ui.tsx";
import { DomainGraphView } from "./DomainGraphView.tsx";
import {
	type AppliedMigrationSummary,
	computeAffectedEndpoints,
	type GitHubContext,
	type PullRequestFile,
	type ResourceChange,
} from "./diff-utils.ts";
import { PrReviewView, type PrReviewSummary } from "./PrReviewView.tsx";
import { StoryboardView } from "./StoryboardView.tsx";
import "./domain-review.css";

export type { PrReviewSummary };

function readStoredReviewed(key: string | null): ReadonlySet<string> {
	if (!key || typeof sessionStorage === "undefined") return new Set();
	try {
		const raw = sessionStorage.getItem(key);
		if (!raw) return new Set();
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed)
			? new Set(parsed.filter((x): x is string => typeof x === "string"))
			: new Set();
	} catch {
		return new Set();
	}
}

/**
 * Loads and displays:
 * - `mode="review"`: PR Review (`Review` with Impact & Proof Ledger + Use-case/Layer slices + Inline traces, and `All tests`).
 * - `mode="explore"`: Whole-system Domain Explorer (`Domain graph` + `Test storyboards`).
 */
export function DomainReviewPanel({
	project,
	fingerprint,
	compareTo,
	compareLabel,
	changedFiles = [],
	resourceChanges = [],
	appliedMigrations = [],
	sharedDatabaseNames,
	github,
	exploreHref,
	mode = "explore",
	activeTab,
	onTabChange,
	extraTab,
	extraTabs,
	onOpenInfrastructure,
	onReviewSummary,
}: {
	readonly project: string;
	readonly fingerprint: string | null | undefined;
	readonly compareTo?: string | null | undefined;
	readonly compareLabel?: string;
	readonly changedFiles?: readonly PullRequestFile[];
	readonly resourceChanges?: readonly ResourceChange[];
	readonly appliedMigrations?: readonly AppliedMigrationSummary[];
	readonly sharedDatabaseNames?: ReadonlySet<string> | undefined;
	readonly github?: GitHubContext | undefined;
	readonly exploreHref?: string | undefined;
	readonly mode?: "explore" | "review";
	readonly activeTab?: string | undefined;
	readonly onTabChange?: ((tab: string) => void) | undefined;
	readonly onOpenInfrastructure?: (() => void) | undefined;
	readonly onReviewSummary?: ((summary: PrReviewSummary) => void) | undefined;
	readonly extraTab?:
		| {
				readonly key: string;
				readonly label: string;
				readonly content: ReactNode;
		  }
		| undefined;
	readonly extraTabs?:
		| readonly {
				readonly key: string;
				readonly label: string;
				readonly content: ReactNode;
		  }[]
		| undefined;
}) {
	const customTabs = extraTabs ?? (extraTab ? [extraTab] : []);
	const [internalActive, setInternalActive] = useState<string>(
		mode === "review" ? "review" : "graph",
	);
	const active = activeTab ?? internalActive;
	const setActive = (next: string) => {
		setInternalActive(next);
		onTabChange?.(next);
	};
	const [focusNodeId, setFocusNodeId] = useState<string | null>(null);
	const [sbFilterEndpoint, setSbFilterEndpoint] = useState<string | null>(null);
	const [sbForceRepos, setSbForceRepos] = useState(false);

	// Lift & persist review progress across tab switches and page reloads (keyed by build fingerprint).
	const storageKey =
		mode === "review" && fingerprint
			? `telos-pr-review:${project}:${fingerprint}`
			: null;
	const [reviewedIds, setReviewedIds] = useState<ReadonlySet<string>>(() =>
		readStoredReviewed(storageKey),
	);
	const [selectedUnitId, setSelectedUnitId] = useState<string | null>(null);
	const [filterMode, setFilterMode] = useState<"all" | "gaps">("all");

	useEffect(() => {
		setReviewedIds(readStoredReviewed(storageKey));
	}, [storageKey]);

	const updateReviewedIds = (
		updater:
			| ReadonlySet<string>
			| ((prev: ReadonlySet<string>) => ReadonlySet<string>),
	) => {
		setReviewedIds((prev) => {
			const next = typeof updater === "function" ? updater(prev) : updater;
			if (storageKey && typeof sessionStorage !== "undefined") {
				try {
					sessionStorage.setItem(storageKey, JSON.stringify([...next]));
				} catch {
					// Ignore quota errors.
				}
			}
			return next;
		});
	};

	const [modelLoaded] = useLoad(
		() =>
			fingerprint
				? registry.getDomainModel({
						project,
						fingerprint,
						...(compareTo ? { compareTo } : {}),
					})
				: Promise.resolve({ model: null, diff: null }),
		[project, fingerprint, compareTo],
	);
	const [sbLoaded] = useLoad(
		async () => {
			if (!fingerprint) return { storyboard: null, baseline: null };
			const [curr, base] = await Promise.all([
				registry.getStoryboard({ project, fingerprint }),
				compareTo && compareTo !== fingerprint
					? registry.getStoryboard({ project, fingerprint: compareTo })
					: Promise.resolve({ storyboard: null }),
			]);
			return { storyboard: curr.storyboard, baseline: base.storyboard };
		},
		[project, fingerprint, compareTo],
	);

	const { affectedEndpoints, changedRepoMethods, touchesRepository } =
		useMemo(() => {
			if (modelLoaded.state !== "ready" || !modelLoaded.value.model) {
				return {
					affectedEndpoints: [] as string[],
					changedRepoMethods: [] as string[],
					touchesRepository: false,
				};
			}
			const aff = computeAffectedEndpoints(
				modelLoaded.value.model,
				modelLoaded.value.diff,
			);
			const repoHit = (modelLoaded.value.diff?.changes ?? []).some(
				(c) =>
					c.category === "infrastructure" &&
					(c.target.startsWith("repository:") ||
						c.target.startsWith("reader:")),
			);
			return {
				affectedEndpoints: [...aff.all],
				changedRepoMethods: [...aff.changedRepoMethods],
				touchesRepository: repoHit,
			};
		}, [modelLoaded]);

	const storyboardTabCount = useMemo(() => {
		if (sbLoaded.state !== "ready" || !sbLoaded.value.storyboard) return 0;
		return sbLoaded.value.storyboard.scenarios.length;
	}, [sbLoaded]);

	return (
		<div className="domain-panel">
			<div className="domain-bar">
				<div className="domain-seg" role="tablist">
					{mode === "review" ? (
						<>
							<button
								type="button"
								className={`domain-chip${active === "review" ? " active" : ""}`}
								onClick={() => setActive("review")}
							>
								Review
							</button>
							<button
								type="button"
								className={`domain-chip${active === "storyboards" ? " active" : ""}`}
								onClick={() => setActive("storyboards")}
							>
								All tests{storyboardTabCount > 0 ? ` (${storyboardTabCount})` : ""}
							</button>
						</>
					) : (
						<>
							<button
								type="button"
								className={`domain-chip${active === "graph" ? " active" : ""}`}
								onClick={() => {
									setFocusNodeId(null);
									setActive("graph");
								}}
							>
								Domain graph
							</button>
							<button
								type="button"
								className={`domain-chip${active === "storyboards" ? " active" : ""}`}
								onClick={() => setActive("storyboards")}
							>
								Test storyboards
								{storyboardTabCount > 0 && (
									<>
										{" "}
										<Pill tone="ok">{storyboardTabCount}</Pill>
									</>
								)}
							</button>
						</>
					)}
					{customTabs.map((tab) => (
						<button
							key={tab.key}
							type="button"
							className={`domain-chip${active === tab.key ? " active" : ""}`}
							onClick={() => setActive(tab.key)}
						>
							{tab.label}
						</button>
					))}
				</div>
				<div className="domain-row">
					{compareLabel && (
						<span className="small muted mono">{compareLabel}</span>
					)}
					{mode === "review" && exploreHref && (
						<a className="small" href={exploreHref}>
							Full architecture →
						</a>
					)}
				</div>
			</div>

			{mode === "review" && active === "review" && (
				<Show of={modelLoaded} skeleton={3}>
					{({ model, diff }) =>
						model ? (
							<PrReviewView
								model={model}
								diff={diff}
								storyboard={
									sbLoaded.state === "ready" ? sbLoaded.value.storyboard : null
								}
								storyboardLoading={sbLoaded.state === "loading"}
								baselineStoryboard={
									sbLoaded.state === "ready" ? sbLoaded.value.baseline : null
								}
								changedFiles={changedFiles}
								resourceChanges={resourceChanges}
								appliedMigrations={appliedMigrations}
								sharedDatabaseNames={sharedDatabaseNames}
								github={github}
								reviewedIds={reviewedIds}
								onChangeReviewedIds={updateReviewedIds}
								selectedUnitId={selectedUnitId}
								onSelectUnitId={setSelectedUnitId}
								filterMode={filterMode}
								onChangeFilterMode={setFilterMode}
								onReviewSummary={onReviewSummary}
								onOpenInfrastructure={onOpenInfrastructure}
								onOpenAllTests={(endpoint) => {
									setSbFilterEndpoint(endpoint ?? null);
									if (touchesRepository) setSbForceRepos(true);
									setActive("storyboards");
								}}
							/>
						) : (
							<Card>
								<Empty title="No domain model recorded for this build">
									Deploy or record requirements with a current Telos CLI to
									populate the PR review here.
								</Empty>
							</Card>
						)
					}
				</Show>
			)}

			{mode === "explore" && active === "graph" && (
				<Show of={modelLoaded} skeleton={3}>
					{({ model, diff }) =>
						model ? (
							<DomainGraphView
								model={model}
								diff={diff}
								focusNodeId={focusNodeId}
								github={github}
								onViewStoryboards={(endpointAddress) => {
									setSbFilterEndpoint(endpointAddress);
									setActive("storyboards");
								}}
							/>
						) : (
							<Card>
								<Empty title="No domain model recorded for this build">
									Deploy or record requirements with a current Telos CLI to
									populate the interactive domain graph, vocabulary, and error
									matrix here.
								</Empty>
							</Card>
						)
					}
				</Show>
			)}

			{active === "storyboards" && (
				<Show of={sbLoaded} skeleton={3}>
					{({ storyboard, baseline }) =>
						storyboard ? (
							<StoryboardView
								storyboard={storyboard}
								baselineStoryboard={baseline}
								changedEndpoints={affectedEndpoints}
								changedRepoMethods={changedRepoMethods}
								filterEndpoint={sbFilterEndpoint}
								defaultShowRepos={sbForceRepos || touchesRepository}
								onClearFilterEndpoint={() => setSbFilterEndpoint(null)}
								onInspectInGraph={
									mode === "explore"
										? (nodeId) => {
												setFocusNodeId(nodeId);
												setActive("graph");
											}
										: undefined
								}
							/>
						) : (
							<Card>
								<Empty title="No test storyboards recorded for this build">
									Run <code>telos test --storyboard</code> before deploying (or
									in CI) so recorded <code>Command → Transaction → Port</code>{" "}
									traces attach to the build.
								</Empty>
							</Card>
						)
					}
				</Show>
			)}

			{customTabs.find((t) => t.key === active)?.content}
		</div>
	);
}
