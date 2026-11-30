import { problemSummary, removedByHand } from "./previewProblems.ts";
import { useEffect, useState } from "react";
import { registry } from "~telos/browser";
import { href } from "../router.ts";
import {
	Button,
	Card,
	Empty,
	Page,
	Pill,
	Show,
	Tabs,
	useLoad,
	useToast,
	when,
} from "../ui.tsx";
import { ORIGIN_WORD, previewTitle, untilWords } from "../words.ts";
import { EnvironmentCanvas } from "./canvas/Canvas.tsx";
import {
	CornerNotice,
	MissingSecrets,
	ReleaseTab,
	StatusSummary,
} from "./canvas/EnvironmentStatus.tsx";
import { ConfirmByName } from "./ConfirmByName.tsx";
import { DeployHistoryFeed, useDeploys } from "./Deploys.tsx";
import { DeploymentCatalog } from "./Deployment.tsx";
import { DomainReviewPanel } from "./domain/DomainReviewPanel.tsx";
import { Secrets } from "./SecretReadiness.tsx";

/**
 * One preview of an environment: what it is a copy of, what made it, when
 * it expires, and what is deployed. Where it runs follows its environment;
 * its secrets are its own on top of the environment's.
 */
export function PreviewPage({
	project,
	environment: routeEnvironment,
	preview: name,
	tab,
}: {
	readonly project: string;
	readonly environment: string;
	readonly preview: string;
	readonly tab: string;
}) {
	const [loaded, reload] = useLoad(
		() => registry.getPreview({ project, preview: name }),
		[project, name],
	);
	const [deploys, reloadDeploys] = useDeploys(project, name);
	const [removing, setRemoving] = useState(false);
	const environment =
		loaded.state === "ready" ? loaded.value.preview.environment : routeEnvironment;
	useEffect(() => {
		if (environment !== routeEnvironment)
			location.replace(href.preview(project, environment, name, tab));
	}, [environment, name, project, routeEnvironment, tab]);
	const tabs = [
		["overview", "Overview"],
		["domain", "Domain"],
		["deploys", "Deployments"],
		["secrets", "Secrets"],
	] as const;
	return (
		<Page
			title={loaded.state === "ready" ? previewTitle(loaded.value.preview) : name}
			fill={tab === "overview" && loaded.state !== "error"}
			actions={
				<a href={href.environment(project, environment, "previews")}>
					Back to previews
				</a>
			}
		>
			<Tabs
				label="Preview navigation"
				active={tab}
				items={tabs.map(([key, label]) => ({
					key,
					label,
					href: href.preview(project, environment, name, key),
				}))}
			/>
			<Show of={loaded}>
				{({ preview }) => {
					switch (tab) {
						case "domain":
							return (
								<DomainReviewPanel
									project={project}
									fingerprint={preview.current?.catalogFingerprint}
								/>
							);
						case "deploys":
							return (
								<DeployHistoryFeed
									project={project}
									environment={name}
									previewBase={environment}
									deploys={deploys}
									reload={reloadDeploys}
								/>
							);
						case "secrets":
							return (
								<Secrets
									project={project}
									environment={name}
									note={`Secrets set here apply to this preview only; anything else is read from ${environment}.`}
								/>
							);
						default:
							return (
								<EnvironmentCanvas
									project={project}
									environment={name}
									previewBase={environment}
									hasRepository
									refreshKey={preview.current?.deployedAt ?? ""}
									summary={(open) => (
										<StatusSummary
											environment={name}
											current={preview.current}
											deploys={deploys}
											readiness={
												preview.expired
													? { tone: "warn", label: untilWords(preview.expiresAt) }
													: undefined
											}
											onOpen={() => open()}
										/>
									)}
									notices={(open) => (
										<>
											{preview.problems.length > 0 && (
												<CornerNotice tone="bad" title={preview.problems.join("\n\n")}>
													{preview.problems.length === 1
														? "1 problem with this preview"
														: `${preview.problems.length} problems with this preview`}{" "}
													·{" "}
													<button type="button" className="link-button" onClick={() => open("preview")}>
														Details
													</button>
												</CornerNotice>
											)}
											<MissingSecrets
												compact
												project={project}
												environment={name}
												base={environment}
												secretsHref={href.preview(project, environment, name, "secrets")}
											/>
										</>
									)}
										details={{
											title: previewTitle(preview),
											subtitle: `Preview of ${environment}`,
											tabs: [
												{
													key: "preview",
													label: "Preview",
													content: (
														<PreviewDetails
															project={project}
															environment={environment}
															preview={preview}
															onRemove={() => setRemoving(true)}
														/>
													),
												},
												{
													key: "release",
													label: "Release",
													content: (
														<ReleaseTab
															project={project}
															environment={name}
															current={preview.current}
															deploys={deploys}
															reloadDeploys={reloadDeploys}
															historyHref={href.preview(project, environment, name, "deploys")}
														/>
													),
												},
												{
													key: "modules",
													label: "Modules",
													content: preview.current ? (
														<DeploymentCatalog
															project={project}
															fingerprint={preview.current.catalogFingerprint}
														/>
													) : (
														<p className="small muted">
															The modules and routes of the live deploy show here once
															this preview is deployed.
														</p>
													),
												},
											],
										}}
								>
									{removing && (
										<RemovePreview
											project={project}
											environment={environment}
											preview={name}
											blocked={preview.problems.length > 0}
											onClose={() => setRemoving(false)}
											onQueued={() => {
												setRemoving(false);
												reload();
												reloadDeploys();
											}}
										/>
									)}
								</EnvironmentCanvas>
							);
					}
				}}
			</Show>
			{loaded.state === "error" && (
				<Card>
					<Empty title={`No preview named ${name}`}>
						It may have expired and been removed.{" "}
						<a href={href.environment(project, environment, "previews")}>Back to previews</a>
					</Empty>
					<Button onClick={reload}>Retry</Button>
				</Card>
			)}
		</Page>
	);
}

type Preview = Awaited<ReturnType<typeof registry.getPreview>>["preview"];

/** What made a preview, how long it lives, what it copies, and the way to remove it. */
function PreviewDetails({
	project,
	environment,
	preview,
	onRemove,
}: {
	readonly project: string;
	readonly environment: string;
	readonly preview: Preview;
	readonly onRemove: () => void;
}) {
	return (
		<>
			{preview.problems.length > 0 && (
				<section className="resource-panel-section">
					<h4>Problems</h4>
					<ul className="preview-problems">
						{preview.problems.map((problem) => (
							<li key={problem}>
								<span className="canvas-dot bad" aria-hidden="true" />
								<div>
									<p>{problemSummary(problem)}</p>
									<details className="small muted">
										<summary>Details</summary>
										<p>{problem}</p>
									</details>
								</div>
							</li>
						))}
					</ul>
				</section>
			)}
			<section className="resource-panel-section">
				<dl className="activity-details">
					<dt>Created by</dt>
					<dd>
						{ORIGIN_WORD[preview.origin] ?? preview.origin}
						{"number" in preview && preview.number !== undefined ? ` · PR #${preview.number}` : ""}
						{preview.branch ? ` · ${preview.branch}` : ""}
					</dd>
					<dt>Lifetime</dt>
					<dd>
						<Pill tone={preview.expired ? "warn" : undefined}>{untilWords(preview.expiresAt)}</Pill>{" "}
						<span className="muted small">
							{preview.problems.some(removedByHand)
								? "but expiring does not remove it (see Problems) · "
								: preview.expired
									? ""
									: "renewed on each deploy · "}
							{when(preview.expiresAt)}
						</span>
					</dd>
					<dt>Copies</dt>
					<dd>
						<a href={href.environment(project, environment)}>{environment}</a>
						{" · "}
						<span className="muted small">where it runs and shared secrets come from there</span>
					</dd>
					{preview.sha && (
						<>
							<dt>Commit</dt>
							<dd>
								<code>{preview.sha.slice(0, 12)}</code>
							</dd>
						</>
					)}
					{preview.cleanup && (
						<>
							<dt>Cleanup</dt>
							<dd className="bad">
								Failed {preview.cleanup.attempts} time
								{preview.cleanup.attempts === 1 ? "" : "s"}, last {when(preview.cleanup.failedAt)}:{" "}
								{preview.cleanup.error}
							</dd>
						</>
					)}
				</dl>
			</section>
			<section className="resource-panel-section canvas-danger">
				<h4>Danger zone</h4>
				<p className="small muted">
					Removing the preview removes its application and the databases made for it.
				</p>
				<Button tone="danger" onClick={onRemove}>
					Remove preview
				</Button>
			</section>
		</>
	);
}

/**
 * Remove a preview on purpose, typing its name to confirm: the way out for
 * one the console does not remove on its own. The console queues the
 * removal with the preview's saved inputs, or with what it knows now.
 */
function RemovePreview({
	project,
	environment,
	preview,
	blocked,
	onClose,
	onQueued,
}: {
	readonly project: string;
	readonly environment: string;
	readonly preview: string;
	/** Whether the preview shows problems: the removal then runs with what is known now. */
	readonly blocked: boolean;
	readonly onClose: () => void;
	readonly onQueued: () => void;
}) {
	const toast = useToast();
	return (
		<ConfirmByName
			title={`Remove ${preview}`}
			subtitle={`Preview of ${environment} · ${project}`}
			name={preview}
			label="Remove preview"
			busyLabel="Removing…"
			action={async (confirm) => {
				await registry.removePreview({ project, preview, confirm });
				toast(`Removing ${preview}`);
				onQueued();
			}}
			onClose={onClose}
		>
			<p>
				This removes the preview {preview}: its application and the database
				instances made for it, with their data.{" "}
				<strong>Its data cannot be recovered.</strong> Instances it shares
				with {environment} are not touched.
			</p>
			{blocked && (
				<p className="notice">
					Telos does not remove this preview on its own. The removal runs with
					its saved inputs if any are kept, otherwise with {environment}'s
					settings as they are now and the preview's last commit.
				</p>
			)}
		</ConfirmByName>
	);
}
