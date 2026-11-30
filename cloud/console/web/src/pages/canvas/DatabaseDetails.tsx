import { useState } from "react";
import { registry } from "~telos/browser";
import { href } from "../../router.ts";
import { Button, Confirm, Pill, useLoad, when } from "../../ui.tsx";
import { implementation, runsOn } from "../../words.ts";
import { anyRegionName } from "../accountRegions.ts";
import type { Connections } from "../connections.ts";
import { ProviderIcon } from "../ProviderIcon.tsx";
import type { JobWait } from "./deployWords.ts";
import {
	accountLabel,
	beingCreated,
	deleteQueued,
	isExternal,
	phaseOf,
	type Resource,
} from "../resources/status.ts";

/** What a database's drawer can ask for. The canvas owns the requests, the retry lock, and the dialogs. */
export type DatabaseActions = {
	/** Without actions: a preview only shows its copies. */
	readonly readOnly: boolean;
	/** The name of the resource being retried; while one is, no other can be. */
	readonly retrying: string | null;
	readonly onRetry: (resource: Resource) => void;
	readonly onEndJob: (id: string) => void;
	readonly onChangeUrl: (name: string) => void;
	readonly onDelete: (resource: Resource) => void;
	readonly onBindings: () => void;
	/** The project has an application that declares databases: without one, nothing answers a name. */
	readonly declares: boolean;
};

/** An external database whose recording failed: there is no record to remove, only a URL to try again. */
const unrecorded = (resource: Resource) =>
	resource.job?.action === "adopt" && resource.status === "failed";

/** How a database stands, where it lives, and what the deployed application makes of it. */
export function DatabaseOverview({
	resource,
	wait,
	connections,
	project,
	previewBase,
	readOnly,
	retrying,
	onRetry,
	onEndJob,
	onChangeUrl,
	onBindings,
	declares,
}: DatabaseActions & {
	readonly resource: Resource;
	/** Why its queued job has not started, when it waits. */
	readonly wait: JobWait | null;
	readonly connections: Connections;
	readonly project: string;
	/** For a preview: the environment whose databases it copies. */
	readonly previewBase: string | undefined;
}) {
	const phase = phaseOf(resource);
	const account = accountLabel(resource, connections);
	const external = isExternal(resource);
	return (
		<>
			<section className="resource-panel-section">
				<div className="canvas-line">
					<h4>Status</h4>
					<Pill tone={phase.tone}>{phase.label}</Pill>
				</div>
				{wait ? (
					<p className="small canvas-wait" role="status">
						{wait.long} This updates by itself.
						{wait.link && (
							<>
								{" "}
								<a href={wait.link.href}>{wait.link.label}</a>
							</>
						)}
					</p>
				) : (
					phase.working && (
						<p className="small muted">
							{external
								? "Adding or removing an external database takes a moment."
								: "Creating or deleting a database takes a minute or more."}{" "}
							This updates by itself.
						</p>
					)
				)}
				{phase.failed && (
					<p className="notice error canvas-error" role="alert">
						{phase.error ?? "No reason was recorded."}
					</p>
				)}
				{(resource.job?.endable ||
					(phase.failed && resource.job?.logsUrl) ||
					(!readOnly && phase.failed === "create") ||
					(!readOnly && !phase.working && external)) && (
					<div className="inline">
						{!readOnly && phase.failed === "create" && (
							<Button
								tone="primary"
								size="sm"
								disabled={retrying !== null}
								onClick={() => onRetry(resource)}
							>
								{retrying === resource.name ? "Retrying…" : "Retry"}
							</Button>
						)}
						{!readOnly && !phase.working && external && (
							<Button
								size="sm"
								aria-label={`Change connection URL for ${resource.name}`}
								onClick={() => onChangeUrl(resource.name)}
							>
								{unrecorded(resource) ? "Try again" : "Change URL"}
							</Button>
						)}
						{resource.job?.endable === "cancel" &&
							(beingCreated(resource) ? (
								<CancelCreation
									name={resource.name}
									onConfirm={() => onEndJob(resource.job?.id ?? "")}
								/>
							) : (
								<Confirm
									label="Cancel"
									armed="Nothing has started. Cancel it?"
									onConfirm={() => onEndJob(resource.job?.id ?? "")}
								/>
							))}
						{resource.job?.endable === "force" && (
							<Confirm
								label="Mark as failed"
								armed="Its build may still run. Mark as failed?"
								onConfirm={() => onEndJob(resource.job?.id ?? "")}
							/>
						)}
						{phase.failed && resource.job?.logsUrl && (
							<a
								className="small"
								href={resource.job.logsUrl}
								target="_blank"
								rel="noreferrer"
							>
								Open build log ↗
							</a>
						)}
					</div>
				)}
				{phase.failed && resource.job && (
					// Why it failed, in its build's own words, here rather than on another page.
					<JobLog key={resource.job.id} project={project} job={resource.job.id} />
				)}
			</section>
			<section className="resource-panel-section">
				<h4>Where it runs</h4>
				<div className="resource-provider">
					<ProviderIcon kind={resource.provider} />
					<div>
						<strong>
							{external
								? runsOn(resource.provider)
								: implementation(resource.provider, "database")}
						</strong>
						{account && <span className="resource-caption">{account}</span>}
					</div>
				</div>
				<dl className="resource-config">
					{resource.region && (
						<>
							<dt>Region</dt>
							<dd>
								{anyRegionName(resource.region)}
								{anyRegionName(resource.region) !== resource.region && (
									<span className="resource-caption mono">{resource.region}</span>
								)}
							</dd>
						</>
					)}
					{resource.forkOf && (
						<>
							<dt>Copied from</dt>
							<dd>{resource.forkOf}, with its data</dd>
						</>
					)}
					<dt>Created</dt>
					<dd>{when(resource.createdAt)}</dd>
					{resource.removedWithOwner && (
						<>
							<dt>Lifetime</dt>
							<dd>Removed with this preview</dd>
						</>
					)}
					{Object.entries(resource.details).map(([key, value]) => (
						<div key={key} className="resource-config-row">
							<dt>{key}</dt>
							<dd className="mono">{value}</dd>
						</div>
					))}
				</dl>
			</section>
			{declares && (
			<section className="resource-panel-section">
				<h4>The application</h4>
				<dl className="resource-config">
					<dt>Answers</dt>
					<dd>
						{resource.boundAs.length ? (
							resource.boundAs.join(", ")
						) : (
							<span className="muted">No declared name</span>
						)}
					</dd>
					<dt>Deployed</dt>
					<dd>
						{resource.deployedAccess === "earlier" ? (
							<>
								Using its earlier {external ? "URL" : "access"} until deployed
								again
								<span className="resource-caption">
									It changed after the application was deployed. The application
									keeps what it was given, and the details shown here are the new
									one's, until it is deployed again.
								</span>
							</>
						) : resource.deployedAccess === "uncertain" ? (
							<>
								Unconfirmed until ready and deployed again
								<span className="resource-caption">
									It was provisioned again and that did not complete (or is in
									progress). What the application reaches is confirmed once it is
									ready and the application is deployed again.
								</span>
							</>
						) : resource.inUse ? (
							"Using it"
						) : (
							<span className="muted">Not using it</span>
						)}
					</dd>
				</dl>
				{!readOnly && (
					<Button size="sm" onClick={onBindings}>
						Change which names it answers
					</Button>
				)}
				{readOnly && previewBase && <BaseNote project={project} base={previewBase} />}
			</section>
			)}
			{!declares && readOnly && previewBase && (
				<BaseNote project={project} base={previewBase} />
			)}
		</>
	);
}

/**
 * Cancelling a database not yet built: said as what it is ("Cancel
 * creation", never a bare Cancel that reads as closing the drawer), and
 * confirmed in place, where the question stays until it is answered.
 */
function CancelCreation({
	name,
	onConfirm,
}: {
	readonly name: string;
	readonly onConfirm: () => void;
}) {
	const [asking, setAsking] = useState(false);
	if (!asking)
		return (
			<Button size="sm" tone="ghost" onClick={() => setAsking(true)}>
				Cancel creation
			</Button>
		);
	return (
		<span className="canvas-cancel-ask" role="group" aria-label={`Cancel creating ${name}?`}>
			<span className="small">Nothing has been built yet. Cancel creating {name}?</span>
			<Button size="sm" tone="danger" data-autofocus onClick={onConfirm}>
				Cancel creation
			</Button>
			<Button size="sm" onClick={() => setAsking(false)}>
				Keep creating
			</Button>
		</span>
	);
}

/** Where a preview's databases are changed: its base environment, by name and link. */
export function BaseNote({ project, base }: { readonly project: string; readonly base: string }) {
	return (
		<p className="small muted">
			A preview's databases are copies of {base}'s, made and removed with the
			preview. Change databases on{" "}
			<a href={href.environment(project, base)}>{base}'s canvas</a>.
		</p>
	);
}

/** Changing an external database's URL, and the danger zone. */
export function DatabaseSettings({
	resource,
	readOnly,
	project,
	previewBase,
	onChangeUrl,
	onDelete,
	onBindings,
	onEndJob,
	wait = null,
}: Pick<DatabaseActions, "readOnly" | "onChangeUrl" | "onDelete" | "onBindings"> & {
	/** Why its queued job has not started, when it waits. */
	readonly wait?: JobWait | null;
	/** End a job not begun: here, a delete waiting for the database to be created. */
	readonly onEndJob?: (id: string) => void;
	readonly resource: Resource;
	readonly project: string;
	readonly previewBase: string | undefined;
}) {
	const phase = phaseOf(resource);
	const external = isExternal(resource);
	const verb = external ? "Remove" : "Delete";
	// Being deleted (or forgotten) already, now or once created: say so, rather than asking to wait.
	const going =
		deleteQueued(resource) ||
		(phase.working &&
			(resource.job?.action === "destroy" || resource.job?.action === "forget"));
	// Being created, its build begun: a delete waits for it to finish. (Before then, Cancel ends it.)
	const whenCreated =
		beingCreated(resource) && resource.job?.endable !== "cancel" && !going;
	if (readOnly)
		return previewBase ? (
			<BaseNote project={project} base={previewBase} />
		) : (
			<p className="small muted">
				A preview's databases are made and removed with the preview.
			</p>
		);
	// Names bound to it on purpose (not its own): the next deploy uses it for them.
	const bound = resource.boundAs.filter((declared) => declared !== resource.name);
	return (
		<>
			{external && (
				<section className="resource-panel-section">
					<h4>Connection URL</h4>
					<p className="small muted">
						Telos keeps the URL sealed and never shows it again. A new one is
						given to the application on its next deploy.
					</p>
					<Button
						size="sm"
						disabled={phase.working}
						onClick={() => onChangeUrl(resource.name)}
					>
						{unrecorded(resource) ? "Try again" : "Change URL"}
					</Button>
				</section>
			)}
			{!unrecorded(resource) && (
				<section className="resource-panel-section canvas-danger">
					<h4>Danger zone</h4>
					<p className="small muted">
						{external
							? `Telos forgets ${resource.name} and its URL. The database itself is not touched.`
							: `Deleting ${resource.name} removes the database and everything stored in it. Its data cannot be recovered.`}
					</p>
					{resource.inUse ? (
						<p className="notice">
							The deployed application is using {resource.name}, so it cannot
							be {external ? "removed" : "deleted"} yet. Bind{" "}
							{resource.boundAs.length ? resource.boundAs.join(", ") : "its names"}{" "}
							to another database and deploy first.{" "}
							<button type="button" className="link-button" onClick={onBindings}>
								Change its bindings
							</button>
						</p>
					) : (
						bound.length > 0 && (
							<p className="notice">
								{resource.name} answers {bound.join(", ")} from the next deploy, so it
								cannot be {external ? "removed" : "deleted"} yet. Bind{" "}
								{bound.length > 1 ? "those names" : "that name"} to another database
								first.{" "}
								<button type="button" className="link-button" onClick={onBindings}>
									Change its bindings
								</button>
							</p>
						)
					)}
					{going ? (
						<div className="inline">
							<p className="small" role="status">
								{deleteQueued(resource)
									? `${resource.name} is ${external ? "removed" : "deleted"} as soon as it is created.`
									: resource.job?.status === "queued"
										? `${resource.name} is waiting to be ${external ? "removed" : "deleted"}.`
										: `${resource.name} is being ${external ? "removed" : "deleted"}.`}{" "}
								Its card goes when it is done.{wait && ` ${wait.long}`}
								{wait?.link && (
									<>
										{" "}
										<a href={wait.link.href}>{wait.link.label}</a>
									</>
								)}
							</p>
							{deleteQueued(resource) && resource.next?.endable === "cancel" && (
								<Button size="sm" onClick={() => onEndJob?.(resource.next?.id ?? "")}>
									Keep it
								</Button>
							)}
						</div>
					) : (
						<>
							<Button
								tone="danger"
								disabled={phase.working && !whenCreated}
								onClick={() => onDelete(resource)}
							>
								{verb} {resource.name}
							</Button>
							{whenCreated ? (
								<p className="small muted">
									It is still being created: it is {external ? "removed" : "deleted"} as soon as
									that finishes.
								</p>
							) : (
								phase.working && (
									<p className="small muted">
										{resource.name} can be {external ? "removed" : "deleted"} once
										it is no longer {phase.label.toLowerCase()}.
									</p>
								)
							)}
						</>
					)}
				</section>
			)}
		</>
	);
}

/** The latest log of a database's job (its failed create, say), read once; it does not change after. */
function JobLog({ project, job }: { readonly project: string; readonly job: string }) {
	const [log, reload] = useLoad(() => registry.resourceJobLog({ project, id: job }), [project, job]);
	if (log.state === "loading") return <p className="small muted">Reading its log…</p>;
	if (log.state === "error")
		return (
			<p className="small muted">
				Its log could not be read.{" "}
				<button type="button" className="link-button" onClick={reload}>
					Try again
				</button>
			</p>
		);
	const { lines, hasBuild, logError } = log.value;
	if (!hasBuild) return null;
	return (
		<details className="canvas-job-log" open>
			<summary>Build log</summary>
			{logError && <p role="alert">{logError}</p>}
			<pre>{lines || "Nothing was logged."}</pre>
		</details>
	);
}
