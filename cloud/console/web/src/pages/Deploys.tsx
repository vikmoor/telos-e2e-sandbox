import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { registry } from "~telos/browser";
import { Dialog } from "../Dialog.tsx";
import { useLive } from "../live.ts";
import { useQueryWorkspace } from "../queries.tsx";
import { href } from "../router.ts";
import { describe } from "../session.ts";
import {
	ago,
	Button,
	Card,
	Confirm,
	Empty,
	type Loaded,
	Pill,
	Show,
	useAction,
	useLoad,
	when,
} from "../ui.tsx";
import { ACTION_WORD, ORIGIN_WORD, runsOn, STATUS_TONE } from "../words.ts";
import { newerThanLive, wasCancelled } from "./canvas/deployWords.ts";
import type { Activity } from "./useEnvironmentDeploys.ts";
import type { Current } from "./Deployment.tsx";
import { deployListOptions, useReloadDeploys } from "./deploymentQueries.ts";
import {
	type RollbackCandidate,
	RollbackDialog,
	RolledBackNotice,
	useRollback,
} from "./Rollback.tsx";

/** One entry of a deploy history as the registry lists it: a console run, a CLI deploy, or an old bulk cleanup. */
type Entry = Awaited<
	ReturnType<typeof registry.listDeploys>
>["deploys"][number];

/**
 * An entry as the pages show it: what it did, to which target (none for a
 * bulk cleanup), and who asked. Only a console run can be retried or rolled
 * back, and it is retried only where the registry says the retry route
 * accepts it (the latest attempt for its target): an archived run never.
 * An operator ends one in flight by one rule: one that has asked for no
 * build (`cancellable`: queued, or running with neither a build nor a
 * request for one) can be cancelled, having built nothing; a running one
 * whose build cannot be found (`stuck`: it asked for one, none is on
 * record, and its start is being recovered) can be marked as failed. Both
 * release its project.
 */
export function viewDeploy(entry: Entry) {
	switch (entry.kind) {
		case "run":
			return {
				...entry,
				from: entry.origin,
				retryable: "retryable" in entry && entry.retryable === true,
				stuck:
					entry.status === "running" &&
					!entry.buildId &&
					entry.startRequestedAt !== undefined &&
					entry.error !== undefined,
				cancellable:
					entry.status === "queued" ||
					(entry.status === "running" &&
						!entry.buildId &&
						entry.startRequestedAt === undefined),
			};
		case "cli":
			return {
				...entry,
				from: "cli",
				retryable: false,
				stuck: false,
				cancellable: false,
				rollbackOf: undefined,
			};
		default:
			return {
				...entry,
				action: "reap" as const,
				target: null,
				from: entry.origin,
				retryable: false,
				stuck: false,
				cancellable: false,
				receipt: undefined,
				url: undefined,
				rollbackOf: undefined,
			};
	}
}
export type Deploy = ReturnType<typeof viewDeploy>;

/** A project's (or one environment's) deploys, refreshed while any is still running. */
export function useDeploys(project: string, environment?: string) {
	const workspace = useQueryWorkspace();
	const reload = useReloadDeploys(project);
	const { data, error, refetch } = useQuery(
		deployListOptions(workspace, project, environment),
	);
	const initialError = data === undefined ? error : null;
	const deploys = useMemo<Loaded<{ readonly deploys: readonly Deploy[] }>>(() => {
		if (data) {
			return {
				state: "ready",
				value: { ...data, deploys: data.deploys.map(viewDeploy) },
			};
		}
		if (initialError) return { state: "error", message: describe(initialError) };
		return { state: "loading" };
	}, [data, initialError]);
	// Read again every few seconds for as long as one is on its way, whatever each reading says: a
	// reading the same as the last (a deploy still queued) must not stop the next.
	const moving =
		deploys.state === "ready" &&
		deploys.value.deploys.some((d) => d.status === "running" || d.status === "queued");
	useLive(() => void refetch({ cancelRefetch: false }), {
		every: 5000,
		enabled: moving,
	});
	return [deploys, reload] as const;
}

/**
 * The latest attempt on an environment that was not a cleanup, for status lines. The registry lists
 * deploys newest first, those asked for at the same time in the order they were asked (its record
 * keeps them so): the first listed is the latest, whatever times it shares.
 */
export function latestAttempt(
	deploys: readonly Deploy[],
	environment: string,
	/** Pass over attempts cancelled before they built anything: what came before them stands. */
	{ counted = false }: { readonly counted?: boolean } = {},
) {
	return deploys.find(
		(d) => d.target?.name === environment && d.action !== "reap" && !(counted && wasCancelled(d)),
	);
}

/** "Deploying", "Last attempt failed", "Deployed", or "Not deployed". */
export function deployState(
	deploys: readonly Deploy[],
	environment: string,
	deployedAt: string | undefined,
) {
	const recent = latestAttempt(deploys, environment, { counted: true });
	if (recent && (recent.status === "running" || recent.status === "queued"))
		return {
			label:
				recent.status === "queued"
					? "Queued"
					: recent.action === "destroy"
						? "Removing"
						: "Deploying",
			tone: "accent" as const,
		};
	if (recent?.status === "failed" && newerThanLive(deploys, recent, deployedAt))
		return { label: "Last attempt failed", tone: "bad" as const };
	return { label: deployedAt ? "Deployed" : "Not deployed", tone: undefined };
}

/** The stage a deploy was made to: an environment's name or a preview's; empty for a bulk cleanup. */
const stageOf = (deploy: Deploy) => deploy.target?.name ?? "";

const targetHref = (project: string, deploy: Deploy, previewBase?: string) => {
	const base =
		deploy.target?.kind === "preview" ? deploy.target.environment : previewBase;
	return base
		? href.preview(project, base, stageOf(deploy))
		: href.environment(project, stageOf(deploy));
};

/** The succeeded deploy whose receipt is the release live now, when it is in this history. */
export function liveReleaseAttempt(
	deploys: readonly Deploy[],
	release: Current,
) {
	return deploys.find(
		(deploy) =>
			deploy.target?.kind === "environment" &&
			deploy.target.name === release.environment &&
			deploy.action === "deploy" &&
			deploy.status === "succeeded" &&
			deploy.receipt?.id === release.id,
	);
}

/** A commit, linked to GitHub when the repository is known. */
export function DeployCommit({
	sha,
	repository,
	prefix,
}: {
	readonly sha: string | undefined;
	readonly repository?: string | undefined;
	readonly prefix?: string;
}) {
	if (!sha) return null;
	const commit = <code title={sha}>{sha.slice(0, 12)}</code>;
	return (
		<>
			{prefix}
			{repository ? (
				<a
					href={`https://github.com/${repository}/commit/${sha}`}
					target="_blank"
					rel="noreferrer"
				>
					{commit} ↗
				</a>
			) : (
				commit
			)}
		</>
	);
}

/**
 * One history: attempts the workspace ran and deploys the CLI recorded, as
 * the registry merges them. Shows the target column when the list spans a
 * project, and lets a finished attempt be run again.
 */
type DeployHistoryProps = {
	readonly project: string;
	/** Only this environment's or preview's deploys. */
	readonly environment?: string;
	/** When `environment` is a preview: the environment it belongs to, for links. */
	readonly previewBase?: string;
	readonly title?: string;
	/**
	 * Shown under a pull request's review, which already says why its
	 * preview failed and offers Request preview: the progress card says
	 * neither again.
	 */
	readonly underReview?: boolean;
};

export function DeployHistory(props: DeployHistoryProps) {
	const [deploys, reload] = useDeploys(props.project, props.environment);
	return <DeployHistoryFeed {...props} deploys={deploys} reload={reload} />;
}

export function DeployHistoryFeed({
	project,
	environment,
	previewBase,
	title = "Deploys",
	deploys,
	reload: reloadDeploys,
	release,
	attemptId,
	underReview = false,
}: DeployHistoryProps & {
	readonly deploys: Loaded<{ readonly deploys: readonly Deploy[] }>;
	readonly reload: () => void;
	readonly release?: Current | null;
	readonly attemptId?: string | undefined;
}) {
	// Only a permanent environment rolls back: a preview follows its pull request.
	const rollsBack = !!environment && !previewBase;
	const [rollback, reloadRollback] = useRollback(
		project,
		rollsBack ? environment : undefined,
	);
	const options =
		rollback.state === "ready" ? (rollback.value ?? undefined) : undefined;
	// What is live changes as deploys finish, so the choices are read again whenever the newest deploy moves.
	const newest =
		deploys.state === "ready" ? deploys.value.deploys[0] : undefined;
	const moved = `${newest?.id}:${newest?.status}`;
	// biome-ignore lint/correctness/useExhaustiveDependencies: reloads when the newest deploy changes, not when the reload function does
	useEffect(() => {
		reloadRollback();
	}, [moved]);
	const [rollingBack, setRollingBack] = useState<RollbackCandidate | null>(
		null,
	);
	const reload = () => {
		reloadDeploys();
		reloadRollback();
	};
	const [selected, setSelected] = useState<Deploy | null>(null);
	const attempts = deploys.state === "ready" ? deploys.value.deploys : [];
	const liveAttempt = release
		? liveReleaseAttempt(attempts, release)
		: undefined;
	const liveCommit = release?.commit ?? liveAttempt?.sha;
	const activityId = attemptId ?? attempts[0]?.id;
	const current =
		selected && deploys.state === "ready"
			? (deploys.value.deploys.find((d) => d.id === selected.id) ?? selected)
			: selected;
	const { run, busy } = useAction(reload);
	return (
		<>
			{release && (
				<div className="deployment-live-release">
					<Card title="Current release" actions={<Pill tone="ok">Live</Pill>}>
						<p>
							Deployed{" "}
							<time
								dateTime={release.deployedAt}
								title={when(release.deployedAt)}
							>
								{ago(release.deployedAt)}
							</time>
							{" · "}
							{runsOn(release.provider)}
						</p>
						<p className="small muted">
							{liveCommit && (
								<>
									Commit{" "}
									<DeployCommit
										sha={liveCommit}
										repository={liveAttempt?.repository}
									/>{" "}
									·{" "}
								</>
							)}
							Build <code>{release.catalogFingerprint.slice(0, 8)}</code>
						</p>
						{liveAttempt && (
							<a
								className="small"
								href={href.deploymentAttempt(
									project,
									release.environment,
									liveAttempt.id,
								)}
							>
								View live deployment →
							</a>
						)}
					</Card>
				</div>
			)}
			<div className="resource-section-heading">
				<h2>{title}</h2>
			</div>
			{options && environment && (
				<RolledBackNotice
					project={project}
					environment={environment}
					options={options}
					reload={reload}
				/>
			)}
			{activityId && (
				<DeploymentActivity
					key={activityId}
					project={project}
					id={activityId}
					targetEnvironment={attemptId ? environment : undefined}
					onRetried={reload}
					underReview={underReview}
				/>
			)}
			<Card flush>
				<Show of={deploys}>
					{({ deploys }) =>
						deploys.length ? (
							<div className="deployment-feed">
								{deploys.map((deploy) => (
									<DeployRow
										key={deploy.id}
										project={project}
										environment={environment}
										previewBase={previewBase}
										deploy={deploy}
										live={options?.live?.id === deploy.id}
										candidates={options?.candidates}
										busy={busy}
										run={run}
										onShowProgress={() => setSelected(deploy)}
										onRollBack={setRollingBack}
									/>
								))}
							</div>
						) : (
							<Empty>No deploys yet.</Empty>
						)
					}
				</Show>
			</Card>
			{deploys.state === "error" && (
				<Button onClick={reload}>Retry deploys</Button>
			)}
			{rollingBack && options?.live && environment && (
				<RollbackDialog
					project={project}
					environment={environment}
					candidate={rollingBack}
					live={options.live}
					automatic={options.automatic}
					onClose={() => setRollingBack(null)}
					onDone={reload}
				/>
			)}
			{current && (
				<DeployProgressDialog
					project={project}
					deploy={current}
					busy={busy}
					onClose={() => setSelected(null)}
					onRetried={() => {
						setSelected(null);
						reload();
					}}
				/>
			)}
		</>
	);
}

/** One deploy of a history: what it did and when and, opened, its details and what can be done with it. */
function DeployRow({
	project,
	environment,
	previewBase,
	deploy,
	live,
	candidates,
	busy,
	run,
	onShowProgress,
	onRollBack,
}: {
	readonly project: string;
	readonly environment: string | undefined;
	readonly previewBase: string | undefined;
	readonly deploy: Deploy;
	/** Whether this deploy is the one live now. */
	readonly live: boolean;
	/** What the environment can be rolled back to, when that is known. */
	readonly candidates: readonly RollbackCandidate[] | undefined;
	/** The history's one lock and action runner, shared by every row. */
	readonly busy: boolean;
	readonly run: ReturnType<typeof useAction>["run"];
	readonly onShowProgress: () => void;
	readonly onRollBack: (candidate: RollbackCandidate) => void;
}) {
	// A deploy is never both stuck and cancellable (see `view`), so one control ends it.
	const ending = deploy.stuck
		? {
				label: "Mark as failed",
				armed:
					"Its build may still run: stop it in CodeBuild first. Mark as failed?",
				done: "Marked as failed",
			}
		: deploy.cancellable
			? {
					label: "Cancel",
					armed: "Nothing has been built. Cancel it?",
					done: "Cancelled",
				}
			: null;
	return (
		<details className="deployment-event">
			<summary>
				<span
					className={`deployment-event-dot ${deploy.status}`}
				/>
				<span>
					<strong>
						{deploy.rollbackOf
							? "Rollback"
							: ACTION_WORD[deploy.action]}
						{live ? " · live" : ""}
						{deploy.status !== "succeeded"
							? ` · ${deploy.status}`
							: ""}
						{!environment && stageOf(deploy) ? (
							<>
								{" · "}
								<a
									href={targetHref(project, deploy, previewBase)}
								>
									{stageOf(deploy)}
								</a>
							</>
						) : null}
						{!environment && !stageOf(deploy)
							? " · all previews"
							: ""}
					</strong>
					<span className="resource-caption">
						{ORIGIN_WORD[deploy.from] ?? deploy.from}
						<DeployCommit
							sha={deploy.receipt?.commit ?? deploy.sha}
							prefix=" · Commit "
						/>
						{deploy.receipt
							? ` · build ${deploy.receipt.catalogFingerprint.slice(0, 8)}`
							: ""}
					</span>
				</span>
				<time title={when(deploy.createdAt)}>
					{ago(deploy.createdAt)}
				</time>
			</summary>
			<div className="deployment-event-body">
				{deploy.error && (
					<p className="notice error">{deploy.error}</p>
				)}
				{deploy.receipt && (
					<p className="small muted">
						Runs on {runsOn(deploy.receipt.provider)}.
					</p>
				)}
				{(deploy.repository || deploy.branch) && (
					<p className="small muted">
						{deploy.repository}
						{deploy.branch ? ` · ${deploy.branch}` : ""}
					</p>
				)}
				<div className="inline">
					<Button size="sm" onClick={onShowProgress}>
						Progress and logs
					</Button>
					{deploy.logsUrl && (
						<a
							href={deploy.logsUrl}
							target="_blank"
							rel="noreferrer"
						>
							Open logs ↗
						</a>
					)}
					{deploy.url && (
						<a href={deploy.url} target="_blank" rel="noreferrer">
							Open ↗
						</a>
					)}
					{deploy.receipt && environment && (
						<DiffDetails
							project={project}
							environment={environment}
							id={deploy.receipt.id}
						/>
					)}
					{ending && (
						<Confirm
							key={ending.done}
							label={ending.label}
							armed={ending.armed}
							onConfirm={() =>
								void run(
									() =>
										registry.failDeploy({
											project,
											id: deploy.id,
										}),
									ending.done,
								)
							}
						/>
					)}
					{deploy.retryable && (
						<Button
							size="sm"
							disabled={busy}
							onClick={() =>
								void run(
									() =>
										registry.retryDeploy({
											project,
											id: deploy.id,
										}),
									"Deploy queued",
								)
							}
						>
							{deploy.status === "failed"
								? "Retry"
								: "Run again"}
						</Button>
					)}
					{candidates
						?.filter((candidate) => candidate.id === deploy.id)
						.map((candidate) => (
							<Button
								key={candidate.id}
								size="sm"
								disabled={busy}
								onClick={() => onRollBack(candidate)}
							>
								Roll back to this
							</Button>
						))}
				</div>
			</div>
		</details>
	);
}

/** One deploy's progress, logs and details, in a dialog. */
function DeployProgressDialog({
	project,
	deploy,
	busy,
	onClose,
	onRetried,
}: {
	readonly project: string;
	readonly deploy: Deploy;
	readonly busy: boolean;
	readonly onClose: () => void;
	readonly onRetried: () => void;
}) {
	const commit = deploy.receipt?.commit ?? deploy.sha;
	return (
		<Dialog
			title={ACTION_WORD[deploy.action]}
			subtitle={`${project} · ${stageOf(deploy) || "all previews"}`}
			busy={busy}
			dirty={false}
			onClose={onClose}
		>
			{() => (
				<div className="integration-modal-body">
					<Pill tone={STATUS_TONE[deploy.status]}>{deploy.status}</Pill>
					<DeploymentActivity
						key={deploy.id}
						project={project}
						id={deploy.id}
						onRetried={onRetried}
					/>
					<dl className="activity-details">
						<dt>Origin</dt>
						<dd>{ORIGIN_WORD[deploy.from] ?? deploy.from}</dd>
						<dt>Started</dt>
						<dd>{when(deploy.startedAt ?? deploy.createdAt)}</dd>
						{deploy.finishedAt && (
							<>
								<dt>Finished</dt>
								<dd>{when(deploy.finishedAt)}</dd>
							</>
						)}
						{deploy.repository && (
							<>
								<dt>Repository</dt>
								<dd>{deploy.repository}</dd>
							</>
						)}
						{deploy.branch && (
							<>
								<dt>Branch</dt>
								<dd>{deploy.branch}</dd>
							</>
						)}
						{commit && (
							<>
								<dt>Commit</dt>
								<dd>
									<DeployCommit sha={commit} repository={deploy.repository} />
								</dd>
							</>
						)}
						{deploy.receipt && (
							<>
								<dt>Build</dt>
								<dd>
									<code>
										{deploy.receipt.catalogFingerprint.slice(0, 12)}
									</code>
								</dd>
								<dt>Runs on</dt>
								<dd>{runsOn(deploy.receipt.provider)}</dd>
							</>
						)}
					</dl>
					{deploy.error && <p className="notice error">{deploy.error}</p>}
					<div className="inline">
						{deploy.logsUrl && (
							<a
								className="btn"
								href={deploy.logsUrl}
								target="_blank"
								rel="noreferrer"
							>
								Open logs ↗
							</a>
						)}
						{deploy.url && (
							<a
								className="btn"
								href={deploy.url}
								target="_blank"
								rel="noreferrer"
							>
								Open ↗
							</a>
						)}
					</div>
				</div>
			)}
		</Dialog>
	);
}

function DiffDetails({
	project,
	environment,
	id,
}: {
	readonly project: string;
	readonly environment: string;
	readonly id: string;
}) {
	const [open, setOpen] = useState(false);
	return (
		<details onToggle={(event) => setOpen(event.currentTarget.open)}>
			<summary>What changed</summary>
			{open && <Diff project={project} environment={environment} id={id} />}
		</details>
	);
}

function Diff({
	project,
	environment,
	id,
}: {
	readonly project: string;
	readonly environment: string;
	readonly id: string;
}) {
	const [diff] = useLoad(
		() => registry.deployDiff({ project, environment, id }),
		[project, environment, id],
	);
	return (
		<Show of={diff} skeleton={2}>
			{({ before, complete, changes }) => {
				if (!complete)
					return (
						<p className="muted small">
							What was deployed before this was not recorded.
						</p>
					);
				if (changes.length === 0)
					return (
						<p className="muted small">
							{before
								? "No change to modules, routes, or databases."
								: "First deploy."}
						</p>
					);
				return (
					<ul className="changes">
						{changes.map((change) => (
							<li key={change.path} className={change.kind}>
								{change.kind === "added"
									? "+"
									: change.kind === "removed"
										? "−"
										: "~"}{" "}
								{change.path}
								{change.kind === "changed"
									? ` ${change.before} → ${change.after}`
									: ` ${change.after ?? change.before}`}
							</li>
						))}
					</ul>
				);
			}}
		</Show>
	);
}

/** One attempt's progress and latest log, read again every few seconds while it runs. */
export function DeploymentActivity({
	project,
	id,
	onRetried,
	targetEnvironment,
	underReview = false,
	openLog = false,
	reading,
	refresh,
}: {
	readonly project: string;
	readonly id: string;
	readonly onRetried: () => void;
	readonly targetEnvironment?: string | undefined;
	/** Under a pull request's review, which says the error and offers Request preview itself. */
	readonly underReview?: boolean;
	/** Show the log open whatever the attempt's state (a canvas's drawer, where it is what was asked for). */
	readonly openLog?: boolean;
	/**
	 * Its activity as the page that shows it already read it (an environment's one reading of its
	 * deploys): shown as is, never read apart, so it says what the rest of the page says.
	 */
	readonly reading?: Activity | undefined;
	/** Read again, when `reading` is given: the page's own look. */
	readonly refresh?: (() => void) | undefined;
}) {
	const { run, busy } = useAction();
	const own = reading === undefined;
	const [loaded, reloadOwn] = useLoad(
		() => (own ? registry.deployActivity({ project, id }) : Promise.resolve(null)),
		[project, id, own],
	);
	const activity: Loaded<Activity> = reading
		? { state: "ready", value: reading }
		: loaded.state === "ready"
			? loaded.value
				? { state: "ready", value: loaded.value }
				: { state: "loading" }
			: loaded;
	const reload = own ? reloadOwn : (refresh ?? reloadOwn);
	// Read again while it is on its way, whatever each reading says.
	useLive(reloadOwn, {
		every: 5000,
		enabled:
			own &&
			activity.state === "ready" &&
			!["succeeded", "failed"].includes(activity.value.status),
	});
	const title = targetEnvironment
		? "Selected deployment attempt"
		: "Deployment progress";
	if (
		targetEnvironment &&
		activity.state === "ready" &&
		activity.value.environment !== targetEnvironment
	)
		return (
			<Card title={title}>
				<Empty>
					This deployment attempt belongs to a different environment.
				</Empty>
			</Card>
		);
	return (
		<Card title={title}>
			<Show of={activity} retry={<Button onClick={reload}>Retry progress and logs</Button>}>
				{(data) => (
					<>
						<p role="status">
							<strong>{data.phase}</strong>
						</p>
						{data.error && !underReview && <p className="notice error">{data.error}</p>}
						{data.phase === "Configuration required" && (
							<p>
								<a
									href={href.environment(project, data.environment, "secrets")}
								>
									Check secrets
								</a>
								{" · "}
								<a
									href={href.environment(project, data.environment, "settings")}
								>
									Check settings
								</a>
							</p>
						)}
						{data.canRetry && !underReview && (
							<Button
								disabled={busy}
								onClick={() =>
									void run(async () => {
										await registry.retryDeploy({ project, id });
										onRetried();
									}, "Retry queued")
								}
							>
								Retry deployment
							</Button>
						)}
						{data.logError && <p role="alert">{data.logError}</p>}
						<details open={openLog || data.status === "failed"}>
							<summary>Latest logs</summary>
							{data.lines ? (
								<pre
									style={{
										maxHeight: "24rem",
										overflow: "auto",
										whiteSpace: "pre-wrap",
										overflowWrap: "anywhere",
									}}
								>
									{data.lines}
								</pre>
							) : (
								// Not log output: said in the page's own words, at its body text's size.
								<p className="small muted">
									{data.hasBuild ? "Waiting for log output…" : "Logs will appear when the build starts."}
								</p>
							)}
							<p className="small muted">
								{/* Read again only while it is on its way: once ended, the log is what it is. */}
								{["succeeded", "failed"].includes(data.status)
									? "Latest 200 log events."
									: "Latest 200 log events. Output refreshes while the deployment is active."}
							</p>
						</details>
						<Button size="sm" onClick={reload}>
							Refresh progress and logs
						</Button>
					</>
				)}
			</Show>
		</Card>
	);
}
