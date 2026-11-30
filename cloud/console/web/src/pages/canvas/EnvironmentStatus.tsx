import type { ReactNode } from "react";
import { href } from "../../router.ts";
import { type Loaded, ago, Button, Pill, when } from "../../ui.tsx";
import { runsOn } from "../../words.ts";
import {
	type Deploy,
	DeployCommit,
	DeploymentActivity,
	deployState,
	latestAttempt,
	liveReleaseAttempt,
} from "../Deploys.tsx";
import type { Current } from "../Deployment.tsx";
import { Requirements, type useRequirements } from "../Requirements.tsx";
import { blocking, waitWords } from "./blockers.ts";
import { type DeployProgress, queuedSentence, waitingWords, wasCancelled } from "./deployWords.ts";
import type { DeployReading } from "../useEnvironmentDeploys.ts";
import { useSecretReadiness } from "../SecretReadiness.tsx";

type Deploys = Loaded<{ readonly deploys: readonly Deploy[] }>;
type RequirementsState = ReturnType<typeof useRequirements>[0];

/**
 * The canvas's corner summary of an environment or preview: what is live,
 * whether a deploy is in flight or failed, and whether it can deploy. The
 * whole of it opens the environment's own drawer, where the rest is.
 */
export function StatusSummary({
	environment,
	current,
	deploys,
	readiness,
	progress,
	onOpen,
}: {
	readonly environment: string;
	readonly current: Current | null;
	readonly deploys: Deploys;
	/** Whether it can deploy, in a few words, with a tone; none for a preview. */
	readonly readiness?: { readonly tone: "ok" | "warn" | "bad" | "accent"; readonly label: string } | undefined;
	/** A deploy on its way, or the last one failed: how far it got, said in place of the latest attempt. */
	readonly progress?: DeployProgress | null | undefined;
	readonly onOpen: () => void;
}) {
	const attempts = deploys.state === "ready" ? deploys.value.deploys : [];
	const latest = latestAttempt(attempts, environment, { counted: true });
	const activity = deployState(attempts, environment, current?.deployedAt);
	// One status: a deploy on its way says how far it got (and readiness, which it already passed,
	// says nothing beside it); the latest attempt otherwise says itself in one pill.
	const inFlight = progress && progress.stage !== "failed";
	const said = progress
		? {
				tone: progress.tone,
				label:
					progress.stage === "queued"
						? "Deploy queued"
						: progress.stage === "failed"
							? "Last deploy failed"
							: "Deploying",
				detail:
					progress.stage === "building"
						? "building…"
						: progress.stage === "deploying"
							? "deploying resources…"
							: progress.detail,
			}
		: latest && activity.tone
			? {
					tone: activity.tone,
					label:
						activity.label === "Last attempt failed"
							? latest.action === "destroy"
								? "Last removal failed"
								: "Last deploy failed"
							: activity.label,
					detail: null,
				}
			: null;
	// Folded to a pill (a card under it), the most important thing now, in this order: a deploy that
	// failed, one under way, one queued, not ready, live. The reason is in the whole summary.
	const fold: { readonly tone: "ok" | "warn" | "bad" | "accent" | ""; readonly label: string } =
		said?.label === "Last deploy failed" || said?.label === "Last removal failed"
			? { tone: "bad", label: said.label === "Last removal failed" ? "Removal failed" : "Deploy failed" }
			: progress && (progress.stage === "building" || progress.stage === "deploying")
				? { tone: "accent", label: progress.stage === "building" ? "Building…" : "Deploying…" }
				: progress?.stage === "queued"
					? { tone: progress.tone, label: "Deploy queued" }
					: said
						? { tone: said.tone, label: said.label }
						: readiness && readiness.tone !== "ok"
							? { tone: readiness.tone, label: readiness.label }
							: current
								? { tone: "ok", label: "Live" }
								: { tone: "", label: latest ? "No active release" : "Not deployed yet" };
	return (
		<button
			type="button"
			className="canvas-summary"
			aria-label={`${environment}: ${current ? `live, deployed ${ago(current.deployedAt)}` : "not deployed"}${said ? `, ${said.label}${said.detail ? ` (${said.detail})` : ""}` : ""}${readiness && !inFlight ? `, ${readiness.label}` : ""}. Show release and readiness`}
			onClick={onOpen}
		>
			<span className="canvas-summary-fold" data-tone={fold.tone || undefined} aria-hidden="true">
				<span className={`canvas-dot ${fold.tone}`} />
				<strong>{fold.label}</strong>
			</span>
			<span className="canvas-summary-line">
				<span className={`canvas-dot ${current ? "ok" : ""}`} aria-hidden="true" />
				<strong>{current ? "Live" : latest ? "No active release" : "Not deployed yet"}</strong>
				{current && (
					<span className="muted">
						{ago(current.deployedAt)} · {runsOn(current.provider)}
					</span>
				)}
			</span>
			{said && (
				<span className="canvas-summary-line canvas-summary-deploy">
					<Pill tone={said.tone}>{said.label}</Pill>
					{said.detail && (
						<span className="muted canvas-summary-detail" title={said.detail}>
							{said.detail}
						</span>
					)}
				</span>
			)}
			{readiness && !inFlight && (
				<span className="canvas-summary-line">
					<Pill tone={readiness.tone}>{readiness.label}</Pill>
				</span>
			)}
			<span className="canvas-summary-more" aria-hidden="true">
				Release and readiness ›
			</span>
		</button>
	);
}

/**
 * The summary's word on readiness: what `Requirements` says at length. What
 * blocks a deploy is said once, beside Deploy in the page's header; here
 * only whether it can deploy.
 */
export function readinessOf(
	requirements: RequirementsState,
	setupRequired: boolean,
): { readonly tone: "ok" | "warn" | "bad" | "accent"; readonly label: string } | undefined {
	if (requirements.state !== "ready") return undefined;
	const data = requirements.value;
	if (setupRequired) return { tone: "warn", label: "Setup required" };
	if (data.ready) return { tone: "ok", label: "Ready to deploy" };
	if (data.inspection?.status === "failed")
		return { tone: "bad", label: "Could not read requirements" };
	if (!data.catalog && data.inspection)
		return { tone: "accent", label: "Reading requirements…" };
	if (!data.catalog) return { tone: "warn", label: "Read requirements to deploy" };
	if (!blocking(data.issues).length && waitWords(data.issues, data.waitsFor))
		return { tone: "accent", label: "Deploy waits for a database" };
	return { tone: "warn", label: "Not ready to deploy" };
}

/** What is live and what is in flight: the release, its endpoints, and the latest attempt. */
export function ReleaseTab({
	project,
	environment,
	current,
	deploys,
	progress,
	reloadDeploys,
	historyHref,
	deployTab,
}: {
	readonly project: string;
	readonly environment: string;
	readonly current: Current | null;
	readonly deploys: Deploys;
	/** How far the latest has got, as the cards, the corner and the Deploy tab say it. */
	readonly progress?: DeployProgress | null | undefined;
	readonly reloadDeploys: () => void;
	readonly historyHref: string;
	/** The drawer's Deploy tab, where the latest attempt's progress and log show; the Deployments page's otherwise. */
	readonly deployTab?: string | undefined;
}) {
	const attempts = deploys.state === "ready" ? deploys.value.deploys : [];
	const latest = latestAttempt(attempts, environment, { counted: true });
	const activity = deployState(attempts, environment, current?.deployedAt);
	const liveAttempt = current ? liveReleaseAttempt(attempts, current) : undefined;
	const liveCommit = current?.commit ?? liveAttempt?.sha;
	const endpoints = current
		? [
				...current.webApps.map((r) => ({ ...r, key: `webApp:${r.name}` })),
				...current.runtimes.map((r) => ({ ...r, key: `runtime:${r.name}` })),
			].filter((r) => r.url)
		: [];
	return (
		<>
			<section className="resource-panel-section">
				<div className="canvas-line">
					<h4>
						{current
							? "Current release"
							: latest
								? "No active release"
								: "Not deployed yet"}
					</h4>
					{current && <Pill tone="ok">Live</Pill>}
				</div>
				{current ? (
					<p className="small muted">
						Deployed{" "}
						<time dateTime={current.deployedAt} title={when(current.deployedAt)}>
							{ago(current.deployedAt)}
						</time>
						{liveCommit ? (
							<>
								{" · Commit "}
								<DeployCommit sha={liveCommit} repository={liveAttempt?.repository} />
							</>
						) : (
							<>
								{" · Build "}
								<code>{current.catalogFingerprint.slice(0, 8)}</code>
							</>
						)}
						{" · "}
						{runsOn(current.provider)}
					</p>
				) : (
					!latest && (
						<p className="small muted">
							Complete deployment readiness to bring this environment online.
						</p>
					)
				)}
				{endpoints.length > 0 && (
					<ul className="canvas-endpoints" aria-label="Live endpoints">
						{endpoints.map((resource) => (
							<li key={resource.key}>
								<a href={resource.url} target="_blank" rel="noreferrer">
									{resource.name} ↗
								</a>
							</li>
						))}
					</ul>
				)}
				<a className="small" href={historyHref}>
					Deployment history →
				</a>
			</section>
			{latest && activity.tone && (
				<section className="resource-panel-section">
					<div className="canvas-line">
						<h4>{latest.action === "destroy" ? "Latest removal" : "Latest deploy"}</h4>
						<Pill tone={activity.tone}>{activity.label}</Pill>
					</div>
					{latest.status === "failed" && latest.error && (
						<p className="small">{latest.error}</p>
					)}
					{latest.status === "queued" && (
						<p className="small muted">
							{queuedSentence(
								progress?.detail ??
									("waitingFor" in latest ? waitingWords(latest.waitingFor, environment) : null),
							)}
						</p>
					)}
					<a className="small" href={deployTab ?? href.deploymentAttempt(project, environment, latest.id)}>
						{latest.status === "failed" ? "View its log" : "View progress and log"} ›
					</a>
				</section>
			)}
			{deploys.state === "loading" && (
				<p className="small muted">Checking deployment activity…</p>
			)}
			{deploys.state === "error" && (
				<div className="small">
					<p role="alert">Latest deploy activity is unavailable. {deploys.message}</p>
					<Button size="sm" onClick={reloadDeploys}>
						Retry deploy activity
					</Button>
				</div>
			)}
		</>
	);
}

/**
 * The latest deploy of the environment, in its drawer: how far it got and its log, read again
 * while it runs, so a deploy is followed without leaving the canvas. The Deployments page has
 * the whole history.
 */
export function DeployTab({
	project,
	environment,
	deploys,
	progress,
	activity,
	reloadDeploys,
}: {
	readonly project: string;
	readonly environment: string;
	readonly deploys: Deploys;
	/** How far it got, as the cards and the corner say it. */
	readonly progress: DeployProgress | null;
	/** The latest attempt's activity, from the same look as `deploys`. */
	readonly activity?: DeployReading["activity"] | undefined;
	readonly reloadDeploys: () => void;
}) {
	const attempts = deploys.state === "ready" ? deploys.value.deploys : [];
	const latest = latestAttempt(attempts, environment);
	if (deploys.state === "loading")
		return <p className="small muted">Checking deployment activity…</p>;
	if (!latest)
		return (
			<section className="resource-panel-section">
				<h4>No deploys yet</h4>
				<p className="small muted">A deploy's progress and log show here while it runs.</p>
			</section>
		);
	const page = href.deploymentAttempt(project, environment, latest.id);
	const active = latest.status === "queued" || latest.status === "running";
	const removal = latest.action === "destroy";
	return (
		<>
			<section className="resource-panel-section">
				<div className="canvas-line">
					<h4>
						{active
							? removal
								? "Removal in progress"
								: "Deploy in progress"
							: removal
								? "Latest removal"
								: "Latest deploy"}
					</h4>
					<Pill
						tone={
							wasCancelled(latest)
								? undefined
								: latest.status === "failed"
									? "bad"
									: latest.status === "succeeded"
										? "ok"
										: "accent"
						}
					>
						{progress?.label ??
							(wasCancelled(latest) ? "Cancelled" : (STATUS_WORDS[latest.status] ?? latest.status))}
					</Pill>
				</div>
				<p className="small muted">
					Asked for{" "}
					<time dateTime={latest.createdAt} title={when(latest.createdAt)}>
						{ago(latest.createdAt)}
					</time>
					<DeployCommit sha={latest.sha} repository={latest.repository} prefix=" · Commit " />
				</p>
				{latest.status === "queued" && (
					<p className="small" role="status">
						{queuedSentence(progress?.detail)}
					</p>
				)}
				<a className="small" href={page}>
					Open in Deployments ↗
				</a>
			</section>
			<DeploymentActivity
				key={latest.id}
				project={project}
				id={latest.id}
				onRetried={reloadDeploys}
				openLog
				reading={activity?.id === latest.id ? activity.value : undefined}
				refresh={reloadDeploys}
			/>
		</>
	);
}

const STATUS_WORDS: Record<string, string> = {
	queued: "Queued",
	running: "Running",
	succeeded: "Succeeded",
	failed: "Failed",
};

/** Whether the environment can deploy, and what to finish first. */
export function ReadinessTab({
	project,
	environment,
	requirements,
	reloadRequirements,
	needsRepository,
	needsConfiguration,
	recordedKey,
}: {
	readonly project: string;
	readonly environment: string;
	readonly requirements: RequirementsState;
	readonly reloadRequirements: () => void;
	readonly needsRepository: boolean;
	readonly needsConfiguration: boolean;
	/** Changes when the live deploy does, so the recorded secrets are read again. */
	readonly recordedKey: string;
}) {
	const catalog = requirements.state === "ready" ? requirements.value.catalog : null;
	return (
		<>
			{requirements.state === "ready" && (needsRepository || needsConfiguration) ? (
				<section className="resource-panel-section">
					<div className="canvas-line">
						<h4>Deployment readiness</h4>
						<Pill tone="warn">Setup required</Pill>
					</div>
					{needsRepository && (
						<p className="small">
							Connect a repository in{" "}
							<a href={href.project(project, "settings")}>Project settings</a>.
						</p>
					)}
					{needsConfiguration && (
						<p className="small">
							Configure the deployment target in{" "}
							<a href={href.environment(project, environment, "settings")}>
								Environment settings
							</a>
							.
						</p>
					)}
				</section>
			) : (
				<Requirements
					project={project}
					environment={environment}
					state={requirements}
					reload={reloadRequirements}
				/>
			)}
			{!catalog && (
				<MissingSecrets
					key={recordedKey}
					project={project}
					environment={environment}
					secretsHref={href.environment(project, environment, "secrets")}
				/>
			)}
		</>
	);
}

/** Secrets the latest recorded catalog requires that have no value here. A preview reads through to its base. */
export function MissingSecrets({
	project,
	environment,
	base,
	secretsHref,
	className = "workspace-notice",
	compact = false,
}: {
	readonly project: string;
	readonly environment: string;
	readonly base?: string | undefined;
	readonly secretsHref: string;
	readonly className?: string;
	/** One line, for the canvas's corner. */
	readonly compact?: boolean;
}) {
	const [secrets] = useSecretReadiness(project, environment, base);
	if (secrets.state !== "ready" || !secrets.value.missing.length) return null;
	const { missing } = secrets.value;
	if (compact)
		return (
			<CornerNotice tone="warn" title={missing.join(", ")}>
				{missing.length} secret{missing.length === 1 ? "" : "s"} missing ·{" "}
				<a href={secretsHref}>Set</a>
			</CornerNotice>
		);
	return (
		<div className={className}>
			<div>
				<strong>
					{missing.length} required secret{missing.length === 1 ? " is" : "s are"} missing
				</strong>
				<p className="resource-caption">{missing.join(", ")} · latest recorded catalog</p>
			</div>
			<a href={secretsHref}>Set secrets →</a>
		</div>
	);
}

/** One short line over the canvas's corner: what needs attention, with the way to it. Details live in the environment's drawer. */
export function CornerNotice({
	tone,
	title,
	children,
}: {
	readonly tone?: "warn" | "bad" | undefined;
	/** The rest of it, on hover. */
	readonly title?: string | undefined;
	readonly children: ReactNode;
}) {
	return (
		<p className="canvas-corner-notice" data-tone={tone} title={title}>
			<span className={`canvas-dot ${tone ?? ""}`} aria-hidden="true" />
			<span>{children}</span>
		</p>
	);
}

/** What the live deploy's health checks say, always with a way to ask again. */
export function HealthSection({
	health,
	onCheck,
}: {
	readonly health: Loaded<{ readonly checks: readonly { readonly name: string; readonly kind: string; readonly ok: boolean }[] }>;
	readonly onCheck: () => void;
}) {
	const checks = health.state === "ready" ? health.value.checks : [];
	const failed = checks.filter((c) => !c.ok);
	return (
		<section className="resource-panel-section">
			<div className="canvas-line">
				<h4>Health</h4>
				{health.state === "ready" && checks.length > 0 && (
					<Pill tone={failed.length ? "bad" : "ok"}>
						{failed.length ? `${failed.length} failing` : "Healthy"}
					</Pill>
				)}
				<Button size="sm" tone="ghost" disabled={health.state === "loading"} onClick={onCheck}>
					{health.state === "loading" ? "Checking…" : "Check again"}
				</Button>
			</div>
			{health.state === "error" ? (
				<p className="small muted">Live health checks are unavailable: {health.message}</p>
			) : health.state === "ready" && checks.length === 0 ? (
				<p className="small muted">Nothing deployed here answers a health check yet.</p>
			) : (
				<ul className="canvas-uses">
					{checks.map((check) => (
						<li key={`${check.kind}:${check.name}`}>
							<span>{check.name}</span>
							<Pill tone={check.ok ? "ok" : "bad"}>{check.ok ? "Answering" : "Check failed"}</Pill>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}
