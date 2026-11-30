import { useEffect, useMemo, useRef, useState } from "react";
import { registry } from "~telos/browser";
import { currentHash, href, navigateHash } from "../router.ts";
import {
	Button,
	Card,
	Empty,
	Page,
	Pill,
	Show,
	Tabs,
	useLoad,
	usePageToast,
} from "../ui.tsx";
import { messageOf } from "../session.ts";
import { progressOf } from "./canvas/deployWords.ts";
import { useFocusRescue } from "./canvas/useFocusRescue.ts";
import { untilWords } from "../words.ts";
import { ENVIRONMENT_CARD } from "./canvas/graph.ts";
import { takeAdd, withSelection } from "./canvas/selection.ts";
import { EnvironmentCanvas } from "./canvas/Canvas.tsx";
import {
	CornerNotice,
	DeployTab,
	ReadinessTab,
	ReleaseTab,
	readinessOf,
	StatusSummary,
} from "./canvas/EnvironmentStatus.tsx";
import { DeploymentCatalog } from "./Deployment.tsx";
import { DomainReviewPanel } from "./domain/DomainReviewPanel.tsx";
import { DeployHistoryFeed, deployState, latestAttempt, useDeploys } from "./Deploys.tsx";
import { useEnvironmentDeploys } from "./useEnvironmentDeploys.ts";
import { blockerWords, waitWords } from "./canvas/blockers.ts";
import type { DeployGuard } from "./canvas/Canvas.tsx";
import { EnvironmentSettings } from "./EnvironmentConfig.tsx";
import { useRequirements } from "./Requirements.tsx";
import { kickWorker } from "./resources/kickWorker.ts";
import { NeedsRepository } from "./resources/NeedsRepository.tsx";
import { RolledBackNotice, useRollback } from "./Rollback.tsx";
import { Secrets } from "./SecretReadiness.tsx";

/** Nothing the project's resource work holds its deploys for: the same list each time. */
const NOTHING_HELD: readonly never[] = [];

/** One environment: whether it is up, what is deployed where, its deploys, previews, secrets, and settings. */
/** The kind of a deploy's toasts on its page: how it ended replaces the one saying it was queued. */
const DEPLOY_TOAST = "deploy";

export function EnvironmentPage({
	project,
	environment,
	tab,
	attemptId,
}: {
	readonly project: string;
	readonly environment: string;
	readonly tab: string;
	readonly attemptId?: string | undefined;
}) {
	const [requirements, reloadRequirements, readinessStale] = useRequirements(
		project,
		environment,
	);
	const [environments, reload] = useLoad(
		() => registry.listEnvironments({ project }),
		[project],
	);
	const reloadEnvironments = useRef(reload);
	reloadEnvironments.current = reload;
	// A deploy's progress and log show in the environment's drawer, on the canvas, rather than on another page.
	const deployTab = withSelection(href.environment(project, environment), {
		card: ENVIRONMENT_CARD,
		view: "deploy",
	});
	const pageToast = usePageToast();
	// The page's one reading of its deploys: header, corner, cards, bar and Deploy tab all show it. A
	// deploy asked for here says how it ended; any that ends has the page read the environment again.
	const watched = useEnvironmentDeploys(project, environment, {
		idle: tab === "overview",
		onEnded: (ended, askedHere) => {
			reloadEnvironments.current();
			if (!askedHere || ended.action !== "deploy") return;
			// How it ended replaces the toast saying it was queued.
			if (ended.status === "succeeded") pageToast(`Deployed ${environment}`, false, undefined, DEPLOY_TOAST);
			else if (/^Cancelled/u.test(ended.error ?? ""))
				pageToast(`Deploy of ${environment} cancelled. Nothing was built.`, false, undefined, DEPLOY_TOAST);
			else
				pageToast(
					`Deploy of ${environment} failed`,
					true,
					{
						label: "View log",
						run: () => {
							navigateHash(deployTab);
						},
					},
					DEPLOY_TOAST,
				);
		},
	});
	const { deploys, activity, reload: reloadDeploys } = watched;
	const [rollback, reloadRollback] = useRollback(project, environment);
	// What is live changes as deploys move on: the environment is read again when any does.
	const moved =
		deploys.state === "ready" ? deploys.value.deploys.map((d) => `${d.id}:${d.status}`).join() : "";
	// biome-ignore lint/correctness/useExhaustiveDependencies: read again when the deploys move, not on every reading
	useEffect(() => {
		if (moved) reload();
	}, [moved]);
	// What the canvas changes (a database added, a binding) can change what the environment says it is.
	useEffect(() => {
		window.addEventListener("telos:environments-changed", reload);
		return () => window.removeEventListener("telos:environments-changed", reload);
	}, [reload]);
	const [projects] = useLoad(() => registry.listProjects(), [project]);
	// A preview opened by an older link as if it were an environment goes to its own page.
	// Only a name that is not one of the project's environments is asked about.
	// A project with no environments has no previews either: nothing to ask.
	const listed =
		environments.state === "ready"
			? environments.value.environments.length === 0 ||
				environments.value.environments.some((e) => e.name === environment)
			: null;
	// Looked for among the previews of the environments that have any, so a name that is neither
	// asks the server for nothing it does not have.
	const [preview] = useLoad(async () => {
		if (listed !== false || environments.state !== "ready")
			return { preview: null };
		const bases = environments.value.environments.filter((e) => e.previews > 0);
		const lists = await Promise.all(
			bases.map((e) =>
				registry
					.listPreviews({ project, environment: e.name })
					.catch(() => ({ previews: [] as readonly { readonly name: string }[] })),
			),
		);
		const base = bases.find((_, i) =>
			lists[i]?.previews.some((p) => p.name === environment),
		);
		return { preview: base ? { environment: base.name } : null };
	}, [project, environment, listed]);
	// A project holding resources only gets a new environment by adding its first resource: its
	// page is opened with Add (`?add=1`) before the environment exists. Any other name nobody has
	// is a link to nothing.
	// biome-ignore lint/correctness/useExhaustiveDependencies: read once per environment, before Add takes it from the address
	const creating = useMemo(() => takeAdd(currentHash()).add, [project, environment]);
	const missing =
		listed === false &&
		!creating &&
		preview.state === "ready" &&
		!preview.value.preview;
	useEffect(() => {
		if (preview.state === "ready" && preview.value.preview)
			location.replace(
				href.preview(
					project,
					preview.value.preview.environment,
					environment,
					tab,
				),
			);
	}, [preview, project, environment, tab]);
	const record =
		projects.state === "ready"
			? projects.value.projects.find((p) => p.name === project)
			: undefined;
	const entry =
		environments.state === "ready"
			? environments.value.environments.find((e) => e.name === environment)
			: undefined;
	const current = entry?.current ?? null;
	// A project with no repository and nothing deployed only holds resources.
	// A recovered project (its record was lost) has no repository on file.
	const repository = record && !record.recovered ? record.repository : undefined;
	const resourcesOnly = !!record && !repository && !record.deployed;
	const deploymentStatus = deploys.state === "ready"
		? deployState(deploys.value.deploys, environment, current?.deployedAt)
		: undefined;
	const [busy, setBusy] = useState(false);
	// Nothing is concluded about deploying before what it rests on is read, nor
	// while an edit is on its way or read before it lands.
	const checking =
		readinessStale ||
		projects.state === "loading" ||
		environments.state === "loading" ||
		requirements.state === "loading";
	const readiness = readinessStale
		? ({ tone: "accent", label: "Checking…" } as const)
		: readinessOf(
				requirements,
				projects.state === "ready" && (!repository || entry?.configured === false),
			);
	const issues = requirements.state === "ready" ? requirements.value.issues : [];
	const catalogRead = requirements.state === "ready" && !!requirements.value.catalog;
	// What blocks a deploy, said once, beside Deploy; a database a deploy waits for does not.
	const deployBlocked = checking
		? null
		: !repository
			? "Connect a repository to deploy"
			: !entry?.configured
				? "Configure this environment in its settings to deploy"
				: !catalogRead
					? (readiness?.label ?? "Finish deployment readiness to deploy")
					: blockerWords(issues);
	const waits =
		checking || deployBlocked
			? null
			: waitWords(
					issues,
					requirements.state === "ready" ? requirements.value.waitsFor : [],
					environment,
				);
	// A deploy of this environment on its way: Deploy waits for it rather than asking again. One just
	// asked for here and not listed yet counts.
	const asked = watched.awaiting;
	const latest =
		deploys.state === "ready" ? latestAttempt(deploys.value.deploys, environment) : undefined;
	// How far it has got: its phase from the same look as the list.
	const phase = latest && activity?.id === latest.id ? activity.value.phase : null;
	// What the canvas says of the latest: one cancelled before it built anything changed nothing.
	const counted =
		deploys.state === "ready"
			? latestAttempt(deploys.value.deploys, environment, { counted: true })
			: undefined;
	const held = requirements.state === "ready" ? requirements.value.waitsFor : NOTHING_HELD;
	const progress = useMemo(
		() =>
			progressOf({
				project,
				environment,
				latest: counted,
				deployedAt: current?.deployedAt,
				phase,
				held,
				link: tab === "overview" ? deployTab : undefined,
				deploys: deploys.state === "ready" ? deploys.value.deploys : undefined,
			}),
		[project, environment, counted, current?.deployedAt, phase, held, tab, deployTab, deploys],
	);
	// The same progress, read again, is the same object: the cards showing it do not redraw for it.
	const progressKey = JSON.stringify(progress);
	// biome-ignore lint/correctness/useExhaustiveDependencies: kept by value
	const stableProgress = useMemo(() => progress, [progressKey]);
	const inFlight =
		latest && (latest.status === "queued" || latest.status === "running")
			? {
					label:
						latest.status === "queued"
							? latest.action === "destroy"
								? "Removal queued"
								: "Deploy queued"
							: latest.action === "destroy"
								? "Removing…"
								: "Deploying…",
					href: tab === "overview" ? deployTab : href.deploymentAttempt(project, environment, latest.id),
				}
			: asked
				? {
						label: "Deploy queued",
						href: tab === "overview" ? deployTab : href.deploymentAttempt(project, environment, asked),
					}
				: null;
	// What the canvas shows changes when a deploy finishes or requirements are read again.
	const refreshKey = `${current?.deployedAt ?? ""}:${
		requirements.state === "ready" ? (requirements.value.catalog?.fingerprint ?? "") : ""
	}`;
	// What the canvas holds unsaved (a drawer's form) is asked about before deploying.
	const deployGuard = useRef<DeployGuard | null>(null);
	// What takes the person to what blocks Deploy, on the canvas (its card, in view).
	const blockerLink = useRef<(() => void) | null>(null);
	// Deploy from the canvas stays on it, where each card shows the deploy's progress; from any
	// other tab, it goes to the attempt.
	const queueDeploy = async () => {
		setBusy(true);
		try {
			const { deploy } = await registry.deployEnvironment({ project, environment });
			watched.started(deploy.id);
			// The deploy starts when the worker next runs; ask it to run now, and look again once it has.
			void kickWorker().then(reloadDeploys);
			reload();
			const attempt = href.deploymentAttempt(project, environment, deploy.id);
			if (tab === "overview")
				pageToast(
					`Deploy of ${environment} queued`,
					false,
					{
						label: "View",
						run: () => {
							navigateHash(deployTab);
						},
					},
					DEPLOY_TOAST,
				);
			else navigateHash(attempt);
		} catch (error) {
			pageToast(messageOf(error), true);
		} finally {
			setBusy(false);
		}
	};
	const deploy = () => {
		if (inFlight) return;
		if (deployGuard.current) deployGuard.current(() => void queueDeploy());
		else void queueDeploy();
	};
	// Deploy pressed takes its own button away (disabled, "Deploy queued"): focus goes to the link to
	// its progress beside it, never the page.
	const actionsRef = useRef<HTMLDivElement>(null);
	useFocusRescue(actionsRef, () => [
		actionsRef.current?.querySelector<HTMLElement>("a"),
		actionsRef.current?.querySelector<HTMLElement>("button"),
	]);
	const tabs = [
		["overview", "Overview"],
		["domain", "Domain"],
		["deploys", "Deployments"],
		["previews", "Previews"],
		["secrets", "Secrets"],
		["settings", "Settings"],
	] as const;
	if (missing)
		return (
			<Page title="Environment not found">
				<Card>
					<Empty title={`No environment called ${environment} in ${project}`}>
						It may have been removed, or the link may be mistyped.{" "}
						<a href={href.project(project)}>Go to {project}'s environments →</a>
					</Empty>
				</Card>
			</Page>
		);
	return (
		<Page
			title={tabs.find(([key]) => key === tab)?.[1] ?? "Overview"}
			fill={tab === "overview"}
			actions={
				resourcesOnly ? undefined : (
					<div className="environment-actions" ref={actionsRef}>
						{inFlight ? (
							<a className="deploy-blocked calm small" href={inFlight.href}>
								View progress ›
							</a>
						) : checking ? (
							<span className="deploy-blocked small muted" role="status">
								Checking readiness…
							</span>
						) : deployBlocked ? (
							// A disabled button cannot say why: the reason is a link beside it, and is said only here.
							<a
								className="deploy-blocked small"
								title={deployBlocked}
								href={withSelection(href.environment(project, environment), {
									card: ENVIRONMENT_CARD,
									view: "readiness",
								})}
								onClick={(event) => {
									// On the canvas: to the card it is about, opened and in view.
									if (!blockerLink.current || event.metaKey || event.ctrlKey || event.shiftKey) return;
									event.preventDefault();
									blockerLink.current();
								}}
							>
								{deployBlocked}
							</a>
						) : (
							waits && (
								<span className="deploy-blocked calm small" title={waits}>
									{waits}
								</span>
							)
						)}
						<Button
							tone="primary"
							disabled={busy || checking || deployBlocked !== null || inFlight !== null}
							title={
								inFlight
									? "A deploy of this environment is on its way"
									: checking
										? "Checking readiness"
										: (deployBlocked ?? waits ?? undefined)
							}
							onClick={deploy}
						>
							{busy ? "Starting…" : inFlight ? inFlight.label : checking ? "Checking…" : "Deploy"}
						</Button>
					</div>
				)
			}
		>
			<Tabs
				label="Environment navigation"
				active={tab}
				items={tabs.map(([key, label]) => ({
					key,
					label,
					...(key === "deploys" && deploymentStatus?.tone
						? { badge: <Pill tone={deploymentStatus.tone}>{deploymentStatus.label}</Pill> }
						: {}),
					href: href.environment(project, environment, key),
				}))}
			/>
			{tab === "overview" ? (
				// The canvas comes first: an environment exists once it holds a resource, so its page opens before then.
				<EnvironmentCanvas
					project={project}
					environment={environment}
					hasRepository={!!repository}
					refreshKey={refreshKey}
					summary={
						resourcesOnly
							? undefined
							: (open) => (
									<StatusSummary
										environment={environment}
										current={current}
										deploys={deploys}
										readiness={readiness}
										progress={stableProgress}
										onOpen={() => open()}
									/>
								)
					}
					notices={() => (
						<>
							{resourcesOnly && (
								<CornerNotice title="This project only holds resources until a repository is connected.">
									No repository yet ·{" "}
									<a href={href.project(project, "settings")}>Connect</a>
								</CornerNotice>
							)}
							{rollback.state === "ready" && rollback.value && (
								<RolledBackNotice
									project={project}
									environment={environment}
									options={rollback.value}
									reload={reloadRollback}
								/>
							)}
						</>
					)}
					details={
						resourcesOnly
							? undefined
							: {
									title: environment,
									subtitle: entry?.branch ? `Environment · follows ${entry.branch}` : "Environment",
									tabs: [
										{
											key: "release",
											label: "Release",
											content: (
												<ReleaseTab
													project={project}
													environment={environment}
													current={current}
													deploys={deploys}
													progress={stableProgress}
													reloadDeploys={reloadDeploys}
													historyHref={href.environment(project, environment, "deploys")}
													deployTab={deployTab}
												/>
											),
										},
										{
											key: "deploy",
											label: "Deploy",
											content: (
												<DeployTab
													project={project}
													environment={environment}
													deploys={deploys}
													progress={stableProgress}
													activity={activity}
													reloadDeploys={reloadDeploys}
												/>
											),
										},
										{
											key: "readiness",
											label: "Readiness",
											content: (
												<ReadinessTab
													project={project}
													environment={environment}
													requirements={requirements}
													reloadRequirements={reloadRequirements}
													needsRepository={projects.state === "ready" && !repository}
													needsConfiguration={entry?.configured === false}
													recordedKey={current?.deployedAt ?? "undeployed"}
												/>
											),
										},
										{
											key: "modules",
											label: "Modules",
											content: current ? (
												<DeploymentCatalog
													project={project}
													fingerprint={current.catalogFingerprint}
												/>
											) : (
												<p className="small muted">
													The modules and routes of the live deploy show here once{" "}
													{environment} is deployed.
												</p>
											),
										},
									],
								}
					}
					deployGuard={deployGuard}
					blockerLink={blockerLink}
					progress={stableProgress}
					deploy={
						resourcesOnly
							? undefined
							: {
									run: deploy,
									busy,
									blocked: deployBlocked,
									checking,
									inFlight,
									waits,
									issues,
								}
					}
				/>
			) : (
				<Show of={environments}>
					{() => {
						if (resourcesOnly && tab !== "secrets")
							return (
								<NeedsRepository
									project={project}
									environment={environment}
									what={
										tab === "deploys"
											? "Deploys"
											: tab === "previews"
												? "Previews"
												: "Environment settings"
									}
								/>
							);
						if (!entry && preview.state === "ready" && !preview.value.preview)
							return (
								<Card>
									<Empty title={`No environment named ${environment}`}>
										It may have been removed.
									</Empty>
								</Card>
							);
						switch (tab) {
							case "domain":
								return (
									<DomainReviewPanel
										project={project}
										fingerprint={
											current?.catalogFingerprint ??
											(requirements.state === "ready"
												? requirements.value.catalog?.fingerprint
												: undefined)
										}
									/>
								);
							case "deploys":
								return (
									<DeployHistoryFeed
										title="Deployment history"
										project={project}
										environment={environment}
										deploys={deploys}
										reload={reloadDeploys}
										release={current}
										attemptId={attemptId}
									/>
								);
							case "previews":
								return (
									<Previews
										project={project}
										environment={environment}
										enabled={entry?.previewsEnabled ?? false}
									/>
								);
							case "secrets":
								return <Secrets project={project} environment={environment} />;
							default:
								return (
									<>
										<EnvironmentSettings project={project} environment={environment} />
										<p className="workspace-settings-link">
											<a href={href.connections()}>Workspace connections →</a>
										</p>
									</>
								);
						}
					}}
				</Show>
			)}
		</Page>
	);
}

function Previews({
	project,
	environment,
	enabled,
}: {
	readonly project: string;
	readonly environment: string;
	readonly enabled: boolean;
}) {
	const [previews, reload] = useLoad(
		() => registry.listPreviews({ project, environment }),
		[project, environment],
	);
	const [deploys] = useDeploys(project);
	useEffect(() => {
		if (deploys.state === "ready") reload();
	}, [deploys, reload]);
	return (
		<>
			<div className="resource-section-heading">
				<h2>Previews of {environment}</h2>
			</div>
			{!enabled && (
				<p className="small muted">
					Previews are off for this environment. Turn them on under{" "}
					<a href={href.environment(project, environment, "settings")}>
						Environment settings
					</a>
					.
				</p>
			)}
			<Show of={previews} retry={<Button onClick={reload}>Retry previews</Button>}>
				{({ previews }) =>
					previews.length ? (
						<PreviewTable
							project={project}
							environment={environment}
							previews={previews}
							deploys={deploys.state === "ready" ? deploys.value.deploys : []}
						/>
					) : (
						<Card flush>
							<Empty title="No previews">
								Open a pull request into this environment's branch to create a
								preview. Closed and expired previews are removed automatically.
								<br />
								<a href={href.project(project, "pulls")}>View pull requests</a>
							</Empty>
						</Card>
					)
				}
			</Show>
		</>
	);
}

/** Previews of one environment as a table. */
function PreviewTable({
	project,
	environment,
	previews,
	deploys,
}: {
	readonly project: string;
	readonly environment: string;
	readonly previews: Awaited<
		ReturnType<typeof registry.listPreviews>
	>["previews"];
	readonly deploys: Parameters<typeof deployState>[0];
}) {
	return (
		<Card flush>
			<table className="application-table">
				<thead>
					<tr>
						<th>Preview</th>
						<th>Status</th>
						<th>Expires</th>
						<th />
					</tr>
				</thead>
				<tbody>
					{previews.map((preview) => {
						const status = deployState(
							deploys,
							preview.name,
							preview.current?.deployedAt,
						);
						const number = "number" in preview ? preview.number : undefined;
						return (
							<tr key={preview.name}>
								<td>
									<a href={href.preview(project, environment, preview.name)}>
										<strong>
											{number !== undefined
												? `PR #${number}`
												: (preview.branch ?? preview.name)}
										</strong>
									</a>
									{(number !== undefined || preview.branch) && (
										<span className="resource-caption">{preview.name}</span>
									)}
								</td>
								<td data-label="Status">
									<Pill tone={preview.cleanup ? "bad" : status.tone}>
										{preview.cleanup ? "Cleanup failed" : status.label}
									</Pill>
								</td>
								<td data-label="Expires">{untilWords(preview.expiresAt)}</td>
								<td>
									{preview.url && (
										<a href={preview.url} target="_blank" rel="noreferrer">
											Open ↗
										</a>
									)}
								</td>
							</tr>
						);
					})}
				</tbody>
			</table>
		</Card>
	);
}
