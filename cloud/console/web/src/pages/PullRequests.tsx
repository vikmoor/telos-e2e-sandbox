import { useEffect, useMemo, useRef, useState } from "react";
import { pullRequestPreviewName } from "telos/platform/targets";
import { registry } from "~telos/browser";
import { href, navigateHash } from "../router.ts";
import {
	Button,
	Card,
	Empty,
	Page,
	Pill,
	Show,
	useAction,
	useLoad,
} from "../ui.tsx";
import { EnvironmentCanvas } from "./canvas/Canvas.tsx";
import type { Change } from "./canvas/graph.ts";
import { DeployHistory } from "./Deploys.tsx";
import {
	DomainReviewPanel,
	type PrReviewSummary,
} from "./domain/DomainReviewPanel.tsx";
import type {
	AppliedMigrationSummary,
	ResourceChange,
} from "./domain/diff-utils.ts";
import { AddDatabase } from "./resources/AddDatabase.tsx";
import { Secrets, useSecretReadiness } from "./SecretReadiness.tsx";

function MissingSecretsBanner({
	project,
	previewName,
	base,
	onOpenPreview,
}: {
	readonly project: string;
	readonly previewName: string;
	readonly base: string;
	readonly onOpenPreview: () => void;
}) {
	const [readiness] = useSecretReadiness(project, previewName, base);
	if (readiness.state !== "ready" || readiness.value.missing.length === 0) {
		return null;
	}
	return (
		<p className="notice">
			<strong>Missing preview secrets:</strong>{" "}
			<code>{readiness.value.missing.join(", ")}</code> ·{" "}
			<button
				type="button"
				className="domain-link-btn"
				onClick={onOpenPreview}
			>
				Configure in Preview tab →
			</button>
		</p>
	);
}

function buildCanvasPrChanges(
	changes: readonly ResourceChange[],
): ReadonlyMap<string, Change> {
	const map = new Map<string, Change>();
	for (const rc of changes) {
		const badge: Change["badge"] =
			rc.kind === "added"
				? "New"
				: rc.kind === "removed"
					? "Leaving"
					: "Edited";
		const says =
			rc.before && rc.after
				? `${rc.before} → ${rc.after}`
				: (rc.after ?? rc.before ?? `${rc.kind} in this PR`);
		const change: Change = { badge, says };
		if (rc.path.startsWith("Database: ")) {
			const name = rc.path.slice("Database: ".length);
			map.set(`database:${name}`, change);
			map.set(`name:${name}`, change);
		} else if (rc.path.startsWith("Runtime: ")) {
			map.set(`runtime:${rc.path.slice("Runtime: ".length)}`, change);
		} else if (rc.path.startsWith("Web app: ")) {
			map.set(`webApp:${rc.path.slice("Web app: ".length)}`, change);
		}
	}
	return map;
}

function PrInfrastructureTab({
	project,
	previewName,
	baseEnvironment,
	baseCatalogFingerprint,
	appliedMigrations,
	changes,
	onOpenPreview,
}: {
	readonly project: string;
	readonly previewName: string;
	readonly baseEnvironment: string | null;
	readonly baseCatalogFingerprint: string | null;
	readonly appliedMigrations: readonly AppliedMigrationSummary[];
	readonly changes: readonly ResourceChange[];
	readonly onOpenPreview: () => void;
}) {
	const [refreshKey, setRefreshKey] = useState(0);
	const [configuringDb, setConfiguringDb] = useState<string | null>(null);
	const [addingDb, setAddingDb] = useState<string | null>(null);
	const [bindTarget, setBindTarget] = useState<string>("");
	const [confirmingBind, setConfirmingBind] = useState(false);
	const [savingBind, setSavingBind] = useState(false);
	const [bindNotice, setBindNotice] = useState<{
		readonly tone: "ok" | "bad";
		readonly text: string;
	} | null>(null);
	const configureRef = useRef<HTMLDivElement | null>(null);

	useEffect(() => {
		if (configuringDb) {
			configureRef.current?.scrollIntoView({
				behavior: "smooth",
				block: "nearest",
			});
		}
	}, [configuringDb]);

	const [baseSecrets] = useSecretReadiness(
		project,
		baseEnvironment ?? previewName,
	);
	const [previewLoaded, reloadPreview] = useLoad(
		() => registry.getPreview({ project, preview: previewName }),
		[project, previewName, refreshKey],
	);
	const [baseInstances, reloadBaseInstances] = useLoad(
		() =>
			baseEnvironment
				? registry.environmentInstances({
						project,
						environment: baseEnvironment,
					})
				: Promise.resolve(null),
		[project, baseEnvironment, refreshKey],
	);
	const [configLoaded, reloadConfig] = useLoad(
		() => registry.getConfig({ project }),
		[project, refreshKey],
	);
	const [connectionsLoaded] = useLoad(
		() => registry.listWorkspaceConnections(),
		[],
	);

	const prChanges = useMemo(() => buildCanvasPrChanges(changes), [changes]);
	const appliedMigrationsByDb = useMemo(
		() => new Map(appliedMigrations.map((m) => [m.name, m.applied])),
		[appliedMigrations],
	);

	const baseSetSecrets = useMemo(
		() =>
			new Set(baseSecrets.state === "ready" ? baseSecrets.value.set : []),
		[baseSecrets],
	);
	const previewDbByName = useMemo(() => {
		const map = new Map<
			string,
			{ readonly use: string; readonly data?: string }
		>();
		if (previewLoaded.state !== "ready") return map;
		for (const r of previewLoaded.value.preview.resources ?? []) {
			if (r.kind === "database") {
				map.set(r.name, {
					use: r.use,
					...("data" in r && r.data ? { data: String(r.data) } : {}),
				});
			}
		}
		return map;
	}, [previewLoaded]);

	const baseResources =
		baseInstances.state === "ready" && baseInstances.value
			? baseInstances.value.resources
			: [];
	const baseBindings =
		baseInstances.state === "ready" && baseInstances.value
			? baseInstances.value.bindings
			: [];
	const baseResourceNames = useMemo(
		() => new Set(baseResources.map((r) => r.name)),
		[baseResources],
	);
	const baseBindingByDeclared = useMemo(
		() => new Map(baseBindings.map((b) => [b.declared, b])),
		[baseBindings],
	);

	const saveExistingBinding = async (declaredName: string, target: string) => {
		if (!baseEnvironment || !target || configLoaded.state !== "ready") return;
		setSavingBind(true);
		setBindNotice(null);
		try {
			const existingMap: Record<string, string> = {};
			for (const b of baseBindings) {
				if (b.resource && b.resource !== b.declared) {
					existingMap[b.declared] = b.resource;
				}
			}
			existingMap[declaredName] = target;
			await registry.putBindings({
				project,
				environment: baseEnvironment,
				databases: existingMap,
				revision: configLoaded.value.revision,
			});
			setBindNotice({
				tone: "ok",
				text: `Bound ${declaredName} → ${target} in ${baseEnvironment} settings. Redeploy preview to apply.`,
			});
			setConfiguringDb(null);
			setBindTarget("");
			setRefreshKey((k) => k + 1);
			reloadPreview();
			reloadBaseInstances();
			reloadConfig();
		} catch (err) {
			setBindNotice({
				tone: "bad",
				text: err instanceof Error ? err.message : "Could not save binding",
			});
		} finally {
			setSavingBind(false);
		}
	};

	const readinessCell = (rc: ResourceChange) => {
		if (rc.path.startsWith("Secret: ") && rc.kind === "added") {
			const name = rc.path.slice("Secret: ".length);
			if (baseSecrets.state !== "ready") {
				return <span className="small muted">Checking…</span>;
			}
			if (baseSetSecrets.has(name)) {
				return <Pill tone="ok">Set in {baseEnvironment ?? "target"}</Pill>;
			}
			return (
				<div className="domain-row">
					<Pill tone="warn">Not set in {baseEnvironment ?? "target"}</Pill>
					{baseEnvironment && (
						<a
							className="small"
							href={href.environment(project, baseEnvironment, "secrets")}
						>
							Set in {baseEnvironment} →
						</a>
					)}
				</div>
			);
		}
		if (rc.path.startsWith("Database: ")) {
			const name = rc.path.slice("Database: ".length);
			const db = previewDbByName.get(name);
			const baseBinding = baseBindingByDeclared.get(name);
			const answeredBy =
				baseBinding && baseResourceNames.has(baseBinding.resource)
					? baseBinding.resource
					: baseResourceNames.has(name)
						? name
						: null;

			if (rc.kind === "added") {
				if (!answeredBy) {
					return (
						<div className="domain-row">
							<Pill tone="warn">
								{db
									? `Not provisioned in ${baseEnvironment ?? "target"}`
									: `Unbound in ${baseEnvironment ?? "target"}`}
							</Pill>
							{db && (
								<Pill tone="ok">
									Preview:{" "}
									{db.use === "share"
										? `shared (${baseEnvironment ?? "base"})`
										: `isolated (${db.data ?? db.use})`}
								</Pill>
							)}
							{baseEnvironment && (
								<Button
									onClick={() => {
										setConfiguringDb(name);
										setBindTarget("");
										setConfirmingBind(false);
										setBindNotice(null);
									}}
								>
									Configure binding
								</Button>
							)}
						</div>
					);
				}
				return (
					<div className="domain-row">
						<Pill tone="ok">
							Bound → {answeredBy} in {baseEnvironment ?? "target"}
						</Pill>
						{db && (
							<Pill tone={db.use === "share" ? "warn" : "ok"}>
								Preview:{" "}
								{db.use === "share"
									? `shared (${baseEnvironment ?? "base"})`
									: `isolated (${db.data ?? db.use})`}
							</Pill>
						)}
					</div>
				);
			}

			// Existing database gaining/changing migrations (check THIS PR's exact migrations, not any old ones!).
			const appliedSet = new Set(appliedMigrationsByDb.get(name) ?? []);
			const prMigrations = [
				...(rc.after ?? "").matchAll(/([0-9]+_[A-Za-z0-9_.-]+\.sql)/gu),
			]
				.map((m) => m[1])
				.filter((x): x is string => !!x);
			const prMigsApplied =
				prMigrations.length > 0 && prMigrations.every((m) => appliedSet.has(m));
			const isShared = db?.use === "share";

			if (isShared && prMigsApplied) {
				return (
					<Pill tone="bad">
						Already applied to {baseEnvironment ?? "production"}&apos;s database
					</Pill>
				);
			}
			if (isShared) {
				return (
					<Pill tone="warn">
						Pending on shared {baseEnvironment ?? "production"} DB
					</Pill>
				);
			}
			return (
				<div className="domain-row">
					{prMigsApplied ? (
						<Pill tone="ok">Applied on isolated preview</Pill>
					) : prMigrations.length > 0 ? (
						<Pill tone="warn">Pending on preview</Pill>
					) : (
						<span className="small muted">Migrations edited</span>
					)}
				</div>
			);
		}
		return (
			<span className="small muted">
				Updates on deploy to {baseEnvironment ?? "target"}
			</span>
		);
	};

	// Only offer databases that do NOT already answer another declared name (platform rule: 1 DB per declared name).
	const unboundBaseResources = baseResources.filter(
		(r) => r.boundAs.length === 0,
	);

	return (
		<div className="domain-panel">
			{bindNotice && (
				<p
					className={`notice${bindNotice.tone === "bad" ? " error" : ""}`}
				>
					{bindNotice.text}
				</p>
			)}

			<Card flush>
				<table className="impact-ledger">
					<thead>
						<tr>
							<th>Resource</th>
							<th>Change</th>
							<th>Readiness ({baseEnvironment ?? "target"})</th>
						</tr>
					</thead>
					<tbody>
						{changes.map((rc) => {
							const tone =
								rc.kind === "removed"
									? "bad"
									: rc.kind === "added"
										? "ok"
										: "warn";
							const detail =
								rc.before && rc.after
									? `${rc.before} → ${rc.after}`
									: (rc.after ?? rc.before ?? "");
							return (
								<tr key={rc.path}>
									<td>
										<div className="domain-row">
											<span className="mono">
												<strong>{rc.path}</strong>
											</span>
											<Pill tone={tone}>{rc.kind}</Pill>
										</div>
									</td>
									<td className="small muted mono">{detail}</td>
									<td>{readinessCell(rc)}</td>
								</tr>
							);
						})}
					</tbody>
				</table>
			</Card>

			{configuringDb && baseEnvironment && (
				<div ref={configureRef}>
					<Card
						title={`Configure binding for ${configuringDb}`}
						actions={
							<Button
								onClick={() => {
									setConfiguringDb(null);
									setConfirmingBind(false);
								}}
							>
								Cancel
							</Button>
						}
					>
						<p className="small muted" style={{ marginTop: 0 }}>
							Saves to <strong>{baseEnvironment}</strong> settings so this
							preview and future {baseEnvironment} deploys know which database
							answers <code>{configuringDb}</code>.
						</p>
						<div
							className="domain-row"
							style={{ gap: "0.75rem", marginTop: "0.5rem" }}
						>
							<Button
								tone="primary"
								onClick={() => setAddingDb(configuringDb)}
							>
								Create new database ({configuringDb})…
							</Button>
							{unboundBaseResources.length > 0 ? (
								<>
									<span className="small muted">
										or bind to an unbound database:
									</span>
									<select
										className="pr-switch-select"
										aria-label={`Bind ${configuringDb} to existing database`}
										value={bindTarget}
										onChange={(e) => {
											setBindTarget(e.target.value);
											setConfirmingBind(false);
										}}
									>
										<option value="">Choose unbound database…</option>
										{unboundBaseResources.map((r) => (
											<option key={r.name} value={r.name}>
												{r.name}
											</option>
										))}
									</select>
									{bindTarget && !confirmingBind && (
										<Button onClick={() => setConfirmingBind(true)}>
											Bind to {bindTarget}
										</Button>
									)}
									{bindTarget && confirmingBind && (
										<Button
											tone="primary"
											disabled={savingBind}
											onClick={() =>
												void saveExistingBinding(configuringDb, bindTarget)
											}
										>
											{savingBind
												? "Saving…"
												: `Confirm: save ${configuringDb} → ${bindTarget} on ${baseEnvironment}`}
										</Button>
									)}
								</>
							) : (
								<span className="small muted">
									Every existing database in {baseEnvironment} already answers a
									declared name — create a new database for{" "}
									<code>{configuringDb}</code>.
								</span>
							)}
						</div>
					</Card>
				</div>
			)}

			{addingDb && baseEnvironment && (
				<AddDatabase
					project={project}
					environment={baseEnvironment}
					name={addingDb}
					change={false}
					taken={[...baseResourceNames]}
					suggestions={[addingDb]}
					connections={
						connectionsLoaded.state === "ready"
							? connectionsLoaded.value.connections
							: []
					}
					connectionsState={connectionsLoaded.state}
					onClose={() => setAddingDb(null)}
					onCreated={(created) => {
						setAddingDb(null);
						setConfiguringDb(null);
						setBindNotice({
							tone: "ok",
							text: `${created.said} Saved to ${baseEnvironment}; redeploy preview to bind it.`,
						});
						setRefreshKey((k) => k + 1);
						reloadPreview();
						reloadBaseInstances();
						reloadConfig();
					}}
				/>
			)}

			<div className="domain-bar">
				<span className="small muted">
					Click any database card to inspect its <strong>Schema</strong>{" "}
					(tables &amp; migrations). Highlighted cards are touched by this PR.
				</span>
				<button
					type="button"
					className="domain-link-btn"
					onClick={onOpenPreview}
				>
					Live URLs, logs &amp; secrets →
				</button>
			</div>

			<EnvironmentCanvas
				embedded
				project={project}
				environment={previewName}
				{...(baseEnvironment ? { previewBase: baseEnvironment } : {})}
				hasRepository
				refreshKey={String(refreshKey)}
				prChanges={prChanges}
				compareTo={baseCatalogFingerprint ?? undefined}
				appliedMigrationsByDb={appliedMigrationsByDb}
				onConfigureBinding={
					baseEnvironment
						? (dbName) => {
								setConfiguringDb(dbName);
								setBindTarget("");
								setConfirmingBind(false);
								setBindNotice(null);
							}
						: undefined
				}
			/>
		</div>
	);
}

function PrPreviewTab({
	project,
	number,
	previewName,
	baseEnvironment,
	deployStatus,
	deployUrl,
	canRedeploy,
	busy,
	inFlight,
	onRedeploy,
}: {
	readonly project: string;
	readonly number: number;
	readonly previewName: string;
	readonly baseEnvironment: string | null;
	readonly deployStatus: string | null;
	readonly deployUrl: string | null;
	readonly canRedeploy: boolean;
	readonly busy: boolean;
	readonly inFlight: boolean;
	readonly onRedeploy: () => void;
}) {
	const [loaded] = useLoad(
		() => registry.getPreview({ project, preview: previewName }),
		[project, previewName, deployStatus],
	);

	const preview = loaded.state === "ready" ? loaded.value.preview : null;
	const current = preview?.current ?? null;
	const dbResources = (preview?.resources ?? []).filter(
		(r) => r.kind === "database",
	);
	const envHref =
		preview && baseEnvironment
			? href.preview(project, preview.environment, preview.name)
			: null;

	return (
		<div className="domain-panel">
			<Card
				title="Live preview"
				actions={
					<div className="domain-row" style={{ gap: "0.6rem" }}>
						{envHref && (
							<a className="small" href={envHref}>
								Open preview environment →
							</a>
						)}
						<Button
							disabled={busy || inFlight || !canRedeploy}
							onClick={onRedeploy}
						>
							{inFlight
								? "Deploying…"
								: deployStatus
									? "Redeploy preview"
									: "Request preview"}
						</Button>
					</div>
				}
			>
				{loaded.state === "loading" ? (
					<p className="small muted">Loading preview…</p>
				) : !preview && !deployUrl ? (
					<p className="small muted">
						No preview is running for PR #{number} yet.
					</p>
				) : (
					<dl className="activity-details">
						{(current?.webApps ?? []).map((app) => (
							<div key={`web:${app.name}`} style={{ display: "contents" }}>
								<dt>Web app ({app.name})</dt>
								<dd>
									<a href={app.url} target="_blank" rel="noreferrer">
										{app.url} ↗
									</a>
								</dd>
							</div>
						))}
						{(current?.runtimes ?? []).map((rt) => (
							<div key={`rt:${rt.name}`} style={{ display: "contents" }}>
								<dt>API ({rt.name})</dt>
								<dd>
									<a href={rt.url} target="_blank" rel="noreferrer">
										{rt.url} ↗
									</a>
								</dd>
							</div>
						))}
						{current &&
							current.webApps.length === 0 &&
							current.runtimes.length === 0 &&
							deployUrl && (
								<>
									<dt>URL</dt>
									<dd>
										<a href={deployUrl} target="_blank" rel="noreferrer">
											{deployUrl} ↗
										</a>
									</dd>
								</>
							)}
						{dbResources.length > 0 && (
							<>
								<dt>Databases</dt>
								<dd>
									<div className="domain-row">
										{dbResources.map((db) => {
											const isShared = db.use === "share";
											const isolatedMode =
												!isShared && "data" in db && db.data
													? db.data
													: db.use;
											return (
												<span key={db.name} className="domain-row">
													<span className="mono small">
														<strong>{db.name}</strong>
													</span>
													<Pill tone={isShared ? "warn" : "ok"}>
														{isShared
															? `Shared with ${baseEnvironment ?? "base"}`
															: `Isolated (${isolatedMode})`}
													</Pill>
												</span>
											);
										})}
									</div>
								</dd>
							</>
						)}
						{current?.commit && (
							<>
								<dt>Deployed commit</dt>
								<dd className="mono small">
									{current.commit.slice(0, 7)}
									{current.deployedAt && (
										<span className="muted">
											{" "}
											· {new Date(current.deployedAt).toLocaleString()}
										</span>
									)}
								</dd>
							</>
						)}
						{preview?.expiresAt && (
							<>
								<dt>Expires</dt>
								<dd className="small">
									{new Date(preview.expiresAt).toLocaleString()}
								</dd>
							</>
						)}
					</dl>
				)}
			</Card>

			<DeployHistory
				project={project}
				environment={previewName}
				{...(baseEnvironment ? { previewBase: baseEnvironment } : {})}
				title="Deployments"
				underReview
			/>

			{baseEnvironment && (
				<Secrets
					project={project}
					environment={previewName}
					note={`Secrets set here apply only to PR #${number}'s preview; everything else inherits from ${baseEnvironment}.`}
				/>
			)}
		</div>
	);
}

export function PullRequests({ project }: { readonly project: string }) {
	const [pulls, reload] = useLoad(
		() => registry.listPullRequests({ project }),
		[project],
	);

	const { run, busy } = useAction(reload);
	return (
		<>
			<div className="resource-section-heading">
				<h2>Pull requests</h2>
				<Button
					disabled={busy}
					onClick={() =>
						void run(() => registry.syncWorkspace(), "GitHub synchronized")
					}
				>
					Sync GitHub
				</Button>
			</div>
			<p>
				Review the running preview and recorded resource changes here. Code
				discussions and required code reviews stay on GitHub.
			</p>
			<Show of={pulls}>
				{({ pulls }) =>
					pulls.length ? (
						<Card flush>
							<table>
								<thead>
									<tr>
										<th>Change</th>
										<th>Branches</th>
										<th />
									</tr>
								</thead>
								<tbody>
									{pulls.map((p) => (
										<tr key={p.number}>
											<td>
												<strong>
													#{p.number} {p.title}
												</strong>
												{p.draft && <Pill>Draft</Pill>}
											</td>
											<td>
												{p.branch} → {p.base}
											</td>
											<td>
												<a
													className="btn sm"
													href={href.pull(project, p.number)}
												>
													Review
												</a>
											</td>
										</tr>
									))}
								</tbody>
							</table>
						</Card>
					) : (
						<Empty title="No open pull requests">
							Open a pull request into a configured environment branch to create
							a preview.
						</Empty>
					)
				}
			</Show>
		</>
	);
}
export function PullRequestPage({
	project,
	number,
}: {
	readonly project: string;
	readonly number: number;
}) {
	const [loaded, reload] = useLoad(
		() => registry.getPullRequest({ project, number }),
		[project, number],
	);
	const [allPulls] = useLoad(
		() => registry.listPullRequests({ project }),
		[project],
	);
	const [activeTab, setActiveTab] = useState<string>("review");
	const [reviewSummary, setReviewSummary] = useState<PrReviewSummary | null>(
		null,
	);
	useEffect(() => {
		setActiveTab("review");
		setReviewSummary(null);
	}, [project, number]);
	const { run, busy } = useAction(reload);
	const shouldPoll =
		loaded.state !== "ready" ||
		loaded.value.deploy?.status === "queued" ||
		loaded.value.deploy?.status === "running" ||
		loaded.value.cleanup?.status === "queued" ||
		loaded.value.cleanup?.status === "running";
	useEffect(() => {
		if (!shouldPoll) return;
		const timer = setInterval(reload, 5000);
		return () => clearInterval(timer);
	}, [reload, shouldPoll]);
	const pageTitle =
		loaded.state === "ready"
			? `#${number}: ${loaded.value.pull.title}`
			: `Pull request #${number}`;
	const openPulls = allPulls.state === "ready" ? allPulls.value.pulls : [];
	const currentPullIdx = openPulls.findIndex((p) => p.number === number);
	const prevPull = currentPullIdx > 0 ? openPulls[currentPullIdx - 1] : undefined;
	const nextPull =
		currentPullIdx >= 0 && currentPullIdx < openPulls.length - 1
			? openPulls[currentPullIdx + 1]
			: undefined;
	return (
		<Page
			title={pageTitle}
			actions={
				<div className="domain-row" style={{ gap: "0.65rem" }}>
					{openPulls.length > 1 && (
						<div className="pr-switcher" role="navigation" aria-label="Switch pull request">
							<a
								className={`domain-chip pr-switch-nav${prevPull ? "" : " disabled"}`}
								href={prevPull ? href.pull(project, prevPull.number) : undefined}
								aria-disabled={!prevPull}
								title={prevPull ? `#${prevPull.number}: ${prevPull.title}` : undefined}
							>
								←
							</a>
							<select
								className="pr-switch-select"
								aria-label="Switch pull request"
								value={String(number)}
								onChange={(e) => {
									const next = Number(e.target.value);
									if (Number.isFinite(next) && next !== number) {
										navigateHash(href.pull(project, next));
									}
								}}
							>
								{!openPulls.some((p) => p.number === number) && (
									<option value={String(number)}>#{number}</option>
								)}
								{openPulls.map((p) => (
									<option key={p.number} value={String(p.number)}>
										#{p.number} · {p.title}
									</option>
								))}
							</select>
							<a
								className={`domain-chip pr-switch-nav${nextPull ? "" : " disabled"}`}
								href={nextPull ? href.pull(project, nextPull.number) : undefined}
								aria-disabled={!nextPull}
								title={nextPull ? `#${nextPull.number}: ${nextPull.title}` : undefined}
							>
								→
							</a>
						</div>
					)}
					{loaded.state === "ready" && (
						<a href={loaded.value.pull.url} target="_blank" rel="noreferrer">
							GitHub PR ↗
						</a>
					)}
					<a href={href.project(project, "pulls")}>All PRs</a>
				</div>
			}
		>
			<Show of={loaded}>
				{(review) => {
					// A preview already on its way is not asked for again.
					const inFlight =
						review.deploy?.status === "queued" ||
						review.deploy?.status === "running";
					const previewName =
						review.preview?.name ?? pullRequestPreviewName(number);
					const baseEnvironment =
						review.preview?.environment ?? review.environment ?? null;
					const canRedeploy =
						!!review.environment &&
						review.pull.state === "open" &&
						!review.pull.draft &&
						!review.pull.fork;
					const triggerDeploy = () =>
						void run(async () => {
							await registry.deployPullRequest({ project, number });
							await registry.syncWorkspace();
						}, review.deploy ? "Preview redeploy requested" : "Preview requested");

					const sharedDatabaseNames = new Set(
						(review.preview?.resources ?? [])
							.filter((r) => r.kind === "database" && r.use === "share")
							.map((r) => r.name),
					);
					const hasBlockingReviewIssues =
						(reviewSummary?.failingCount ?? 0) > 0 ||
						(reviewSummary?.removedTestsCount ?? 0) > 0;

					const previewTabContent = (
						<PrPreviewTab
							project={project}
							number={number}
							previewName={previewName}
							baseEnvironment={baseEnvironment}
							deployStatus={review.deploy?.status ?? null}
							deployUrl={review.deploy?.url ?? null}
							canRedeploy={canRedeploy}
							busy={busy}
							inFlight={inFlight}
							onRedeploy={triggerDeploy}
						/>
					);

					return (
					<>
							<div className="pr-top-actions">
								<div className="domain-row">
									<span className="small mono">
										<strong>{review.pull.branch}</strong> →{" "}
										<strong>{review.environment ?? review.pull.base}</strong>{" "}
										<span className="muted">
											({review.pull.sha.slice(0, 7)})
										</span>
									</span>
									<button
										type="button"
										onClick={() => setActiveTab("preview")}
										style={{
											appearance: "none",
											background: "none",
											border: "none",
											padding: 0,
											cursor: "pointer",
										}}
										title="Open Preview tab"
									>
										<Pill
											tone={
												review.deploy?.status === "succeeded"
													? "ok"
													: review.deploy?.status === "failed"
														? "bad"
														: "warn"
											}
										>
											Preview:{" "}
											{review.deploy?.status === "succeeded"
												? "ready"
												: (review.deploy?.status ?? "not deployed")}
										</Pill>
									</button>
									{review.deploy?.url && (
										<a
											className="small"
											href={review.deploy.url}
											target="_blank"
											rel="noreferrer"
										>
											Open preview ↗
										</a>
									)}
									{review.approval && (
										<Pill tone="ok">
											Approved by {review.approval.identity}
										</Pill>
									)}
								</div>
								<div className="domain-row">
									{reviewSummary && (
										<span className="domain-row">
											{reviewSummary.failingCount > 0 && (
												<Pill tone="bad">
													{reviewSummary.failingCount} failing
												</Pill>
											)}
											{reviewSummary.removedTestsCount > 0 && (
												<Pill tone="bad">
													{reviewSummary.removedTestsCount} test
													{reviewSummary.removedTestsCount === 1 ? "" : "s"}{" "}
													removed
												</Pill>
											)}
											{reviewSummary.unprovenCount > 0 && (
												<Pill tone="bad">
													{reviewSummary.unprovenCount} untested
												</Pill>
											)}
											{reviewSummary.totalSteps > 0 && (
												<span className="small muted">
													{reviewSummary.reviewedSteps}/
													{reviewSummary.totalSteps} reviewed
												</span>
											)}
										</span>
									)}
									{!review.ready && (
										<Button
											tone="primary"
											disabled={busy || inFlight || !canRedeploy}
											onClick={triggerDeploy}
										>
											{review.deploy?.status === "queued"
												? "Preview queued"
												: review.deploy?.status === "running"
													? "Preview deploying…"
													: "Request preview"}
										</Button>
									)}
									<Button
										tone={
											review.ready && !hasBlockingReviewIssues
												? "primary"
												: undefined
										}
										disabled={busy || !review.ready || !!review.approval}
										onClick={() =>
											void run(
												() =>
													registry.approvePullRequest({
														project,
														number,
														runId: review.deploy!.id,
														sha: review.pull.sha,
														settingsRevision: review.settingsRevision ?? "",
													}),
												"Preview approved",
											)
										}
									>
										Approve preview
									</Button>
									<Button
										disabled={busy || !review.approval || !review.ready}
										onClick={() =>
											void run(
												() =>
													registry.mergePullRequest({
														project,
														number,
														sha: review.pull.sha,
													}),
												"Pull request merged",
											)
										}
									>
										Merge PR
									</Button>
								</div>
							</div>

							{review.deploy?.error && (
								<p className="notice error">{review.deploy.error}</p>
							)}
							{review.preview && (
								<MissingSecretsBanner
									project={project}
									previewName={review.preview.name}
									base={review.preview.environment}
									onOpenPreview={() => setActiveTab("preview")}
								/>
							)}
							{review.problems.map((problem) => (
								<p key={problem} className="notice error">
									{problem}
								</p>
							))}
							{review.pull.state === "open" && !review.ready && (
								<p className="notice">
									Approval requires a successful, current preview. New code,
									changed settings, or removal of the preview invalidates
									approval.
								</p>
							)}
							{review.cleanup && (
								<div className="notice">
									<p>Preview cleanup: {review.cleanup.status}</p>
									{review.cleanup.status === "failed" && (
										<Button
											disabled={busy}
											onClick={() =>
												void run(
													() =>
														registry.retryDeploy({
															project,
															id: review.cleanup!.id,
														}),
													"Cleanup retry queued",
												)
											}
										>
											Retry cleanup
										</Button>
									)}
								</div>
							)}

							{!review.comparisonAvailable ? (
								<div className="domain-panel">
									<p className="small muted">
										Architecture &amp; behavior review will appear after the
										preview deploys.
									</p>
									{previewTabContent}
								</div>
							) : (
								<DomainReviewPanel
									key={`${project}#${number}`}
									mode="review"
									project={project}
									fingerprint={review.catalogFingerprint}
									compareTo={review.baseCatalogFingerprint}
									changedFiles={review.changedFiles}
									resourceChanges={review.changes}
									appliedMigrations={review.migrations}
									sharedDatabaseNames={sharedDatabaseNames}
									activeTab={activeTab}
									onTabChange={setActiveTab}
									onReviewSummary={setReviewSummary}
									onOpenInfrastructure={
										review.changes.length > 0
											? () => setActiveTab("infrastructure")
											: undefined
									}
									extraTabs={[
										...(review.changes.length > 0
											? [
													{
														key: "infrastructure",
														label: `Infrastructure (${review.changes.length})`,
														content: (
															<PrInfrastructureTab
																project={project}
																previewName={previewName}
																baseEnvironment={baseEnvironment}
																baseCatalogFingerprint={
																	review.baseCatalogFingerprint
																}
																appliedMigrations={review.migrations}
																changes={review.changes}
																onOpenPreview={() => setActiveTab("preview")}
															/>
														),
													},
												]
											: []),
										{
											key: "preview",
											label: "Preview",
											content: previewTabContent,
										},
									]}
									exploreHref={
										review.preview
											? href.preview(
													project,
													review.preview.environment,
													review.preview.name,
													"domain",
												)
											: undefined
									}
									github={{
										pullUrl: review.pull.url,
										sha: review.pull.sha,
										baseSha: review.baseSha ?? undefined,
										directory: review.directory ?? undefined,
									}}
								/>
							)}
						{activeTab !== "preview" &&
							(inFlight || review.deploy?.status === "failed") && (
								<div className="pull-history">
									<DeployHistory
										project={project}
										environment={previewName}
										title="Preview deployment logs"
										underReview
									/>
								</div>
							)}
					</>
					);
				}}
			</Show>
		</Page>
	);
}
