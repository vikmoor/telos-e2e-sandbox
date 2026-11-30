import { PullRequests } from "./PullRequests.tsx";
import { useEffect, useState } from "react";
import { registry } from "~telos/browser";
import { href, navigateHash } from "../router.ts";
import {
	ago,
	Button,
	Card,
	Empty,
	Field,
	Page,
	Pill,
	Show,
	useAction,
	useLoad,
	when,
} from "../ui.tsx";
import { DeployHistoryFeed, deployState, useDeploys } from "./Deploys.tsx";
import { NewEnvironment } from "./EnvironmentConfig.tsx";
import { withAdd } from "./canvas/selection.ts";
import { NeedsRepository } from "./resources/NeedsRepository.tsx";
import { RepositoryFields, useRepositoryChoice } from "./RepositoryChoice.tsx";
import { ProjectSecrets } from "./SecretReadiness.tsx";

type Environments = Awaited<
	ReturnType<typeof registry.listEnvironments>
>["environments"];

export function ProjectPage({
	project,
	tab,
}: {
	readonly project: string;
	readonly tab: string;
}) {
	const [environments, reloadEnvironments] = useLoad(
		() => registry.listEnvironments({ project }),
		[project],
	);
	const [projects, reloadProjects] = useLoad(
		() => registry.listProjects(),
		[project],
	);
	const [deploys, reloadDeploys] = useDeploys(project);
	const [adding, setAdding] = useState(tab === "new-environment");
	useEffect(() => {
		if (tab === "new-environment") setAdding(true);
	}, [tab]);
	useEffect(() => {
		if (deploys.state === "ready") reloadEnvironments();
	}, [deploys, reloadEnvironments]);
	const record =
		projects.state === "ready"
			? projects.value.projects.find((p) => p.name === project)
			: undefined;
	// Where its code lives: nothing on file for a recovered project, whose record was lost.
	const code = record && !record.recovered ? record : undefined;
	// A project with no repository and nothing deployed only holds resources.
	const resourcesOnly = !!record && !code?.repository && !record.deployed;
	const active =
		tab === "pulls"
			? "pulls"
			: tab === "deploys"
				? "deploys"
				: tab === "settings"
					? "settings"
					: "environments";
	return (
		<Page
			title={
				active === "pulls"
					? "Pull requests"
					: active === "settings"
						? "Project settings"
						: active === "deploys"
							? "All deployments"
							: "Environments"
			}
			sub={
				code?.repository ? (
					<a
						href={`https://github.com/${code.repository}`}
						target="_blank"
						rel="noreferrer"
					>
						{code.repository} ↗
					</a>
				) : undefined
			}
			actions={
				active === "environments" && !adding ? (
					<div className="environment-actions">
						<a className="small" href={href.project(project, "deploys")}>
							View deployment history
						</a>
						<Button tone="primary" onClick={() => setAdding(true)}>
							Add environment
						</Button>
					</div>
				) : active === "deploys" ? (
					<a href={href.project(project, "environments")}>Back to environments</a>
				) : undefined
			}
		>
			{resourcesOnly && (active === "pulls" || active === "deploys") ? (
				<NeedsRepository
					project={project}
					what={active === "pulls" ? "Pull requests" : "Deploys"}
				/>
			) : active === "pulls" ? (
				<PullRequests project={project} />
			) : active === "settings" ? (
				<>
					<RepositoryCard
						project={project}
						repository={code?.repository}
						directory={code?.directory}
								onChange={reloadProjects}
							/>
							<ProjectSecrets project={project} />
						</>
			) : active === "deploys" ? (
				<DeployHistoryFeed
					project={project}
					title="Every deploy of this project"
					deploys={deploys}
					reload={reloadDeploys}
				/>
			) : (
				<>
					{resourcesOnly && (
						<div className="workspace-notice">
							<div>
								<strong>No repository connected</strong>
								<p>
									This project holds resources only. Connect a repository to
									deploy an application that uses them.
								</p>
							</div>
							<a href={href.project(project, "settings")}>
								Connect a repository →
							</a>
						</div>
					)}
					{adding && resourcesOnly && (
						<NewResourceEnvironment
							project={project}
							taken={
								environments.state === "ready"
									? environments.value.environments.map((e) => e.name)
									: []
							}
							onCancel={() => {
								setAdding(false);
								if (tab === "new-environment")
									navigateHash(href.project(project, "environments"));
							}}
						/>
					)}
					{adding && !resourcesOnly && projects.state !== "loading" && (
						<NewEnvironment
							project={project}
							onCancel={() => {
								setAdding(false);
								if (tab === "new-environment")
									navigateHash(href.project(project, "environments"));
							}}
							onSaved={(name) => {
								setAdding(false);
								reloadEnvironments();
								navigateHash(href.environment(project, name));
							}}
						/>
					)}
					<Show of={environments} retry={<Button onClick={reloadEnvironments}>Retry environments</Button>}>
						{({ environments, problems }) => (
							<>
								{problems.map((problem) => (
									<p key={problem} className="notice">
										{problem}
									</p>
								))}
								<EnvironmentTable
									project={project}
									resourcesOnly={resourcesOnly}
									environments={environments}
									deploys={
										deploys.state === "ready" ? deploys.value.deploys : []
									}
								/>
								{deploys.state === "error" && (
									<p className="small muted">
										Live deploy status unavailable.{" "}
										<Button size="sm" onClick={reloadDeploys}>
											Retry
										</Button>
									</p>
								)}
							</>
						)}
					</Show>
				</>
			)}
		</Page>
	);
}

/** Name an environment in a project that holds resources only. It exists once it has its first resource. */
function NewResourceEnvironment({
	project,
	taken,
	onCancel,
}: {
	readonly project: string;
	readonly taken: readonly string[];
	readonly onCancel: () => void;
}) {
	const [name, setName] = useState("");
	return (
		<Card title="New environment">
			<form
				className="form"
				onSubmit={(event) => {
					event.preventDefault();
					// Opened with Add, for its first resource: the environment exists once it has one.
					navigateHash(withAdd(href.environment(project, name)));
				}}
			>
				<Field
					label="Environment name"
					help={
						taken.includes(name)
							? `${name} already exists. Continue to open its resources.`
							: "Lowercase letters, digits, and dashes, such as production. Next you add its first resource; the environment appears in this list once it has one."
					}
				>
					<input
						className="input"
						required
						autoFocus
						pattern="[a-z][a-z0-9\-]*"
						title="Lowercase letters, digits, and dashes, starting with a letter"
						value={name}
						onChange={(e) => setName(e.target.value)}
						placeholder="production"
					/>
				</Field>
				<span className="inline">
					<Button tone="primary" type="submit" disabled={!name}>
						Continue to resources
					</Button>
					<Button tone="ghost" onClick={onCancel}>
						Cancel
					</Button>
				</span>
			</form>
		</Card>
	);
}

function EnvironmentTable({
	project,
	environments,
	deploys,
	resourcesOnly,
}: {
	readonly project: string;
	readonly environments: Environments;
	readonly deploys: Parameters<typeof deployState>[0];
	readonly resourcesOnly: boolean;
}) {
	if (!environments.length)
		return (
			<Card flush>
				<Empty title="No environments yet">
					{resourcesOnly
						? "Add an environment, then add the resources it keeps."
						: "Add an environment to get started."}
				</Empty>
			</Card>
		);
	const resourceCount = (environment: Environments[number]) => (
		<a href={href.environment(project, environment.name)}>
			{environment.resources}
		</a>
	);
	if (resourcesOnly)
		return (
			<Card flush>
				<table className="application-table">
					<thead>
						<tr>
							<th>Environment</th>
							<th>Resources</th>
						</tr>
					</thead>
					<tbody>
						{environments.map((environment) => (
							<tr key={environment.name}>
								<td>
									<a
										href={href.environment(project, environment.name)}
									>
										<strong>{environment.name}</strong>
									</a>
								</td>
								<td data-label="Resources">{resourceCount(environment)}</td>
							</tr>
						))}
					</tbody>
				</table>
			</Card>
		);
	return (
		<Card flush>
			<table className="application-table">
				<thead>
					<tr>
						<th>Environment</th>
						<th>Status</th>
						<th>Resources</th>
						<th>Previews</th>
						<th>Last deploy</th>
						<th />
					</tr>
				</thead>
				<tbody>
					{environments.map((environment) => {
						const status = deployState(
							deploys,
							environment.name,
							environment.current?.deployedAt,
						);
						return (
							<tr key={environment.name}>
								<td>
									<a href={href.environment(project, environment.name)}>
										<strong>{environment.name}</strong>
									</a>
									{environment.branch && (
										<span className="resource-caption">
											{environment.branch}
											{!environment.configured ? " · not in configuration" : ""}
										</span>
									)}
								</td>
								<td data-label="Status">
									<Pill tone={status.tone}>{status.label}</Pill>
								</td>
								<td data-label="Resources">{resourceCount(environment)}</td>
								<td data-label="Previews">
									{environment.previewsEnabled || environment.previews > 0 ? (
										<a
											href={href.environment(
												project,
												environment.name,
												"previews",
											)}
										>
											{environment.previews}
											{environment.previewsEnabled ? "" : " (off)"}
										</a>
									) : (
										<span className="muted">off</span>
									)}
								</td>
								<td
									data-label="Last deploy"
									title={
										environment.current
											? when(environment.current.deployedAt)
											: undefined
									}
								>
									{environment.current
										? ago(environment.current.deployedAt)
										: "—"}
								</td>
								<td>
									{environment.url && (
										<a
											aria-label={`Open ${environment.name}`}
											href={environment.url}
											target="_blank"
											rel="noreferrer"
										>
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

/** Where the project's code lives. Pull requests and pushes there reach it, and the workspace can deploy it by itself. */
function RepositoryCard({
	project,
	repository,
	directory,
	onChange,
}: {
	readonly project: string;
	readonly repository?: string | undefined;
	readonly directory?: string | undefined;
	readonly onChange: () => void;
}) {
	const [connections] = useLoad(() => registry.listWorkspaceConnections(), []);
	const installed =
		connections.state === "ready" &&
		connections.value.connections.some(
			(c) => c.id === "github" && c.status === "verified",
		);
	const [editing, setEditing] = useState(false);
	const choice = useRepositoryChoice(installed && editing);
	const { repository: chosen, directory: dir } = choice;
	const { setRepository: setChosen, setDirectory: setDir } = choice;
	useEffect(() => {
		if (!editing) {
			setChosen(repository ?? "");
			setDir(directory ?? ".");
		}
	}, [repository, directory, editing, setChosen, setDir]);
	const { run, busy } = useAction(() => {
		setEditing(false);
		onChange();
	});
	return (
		<Card
			title="Repository"
			hint={
				repository
					? "Pull requests and pushes here reach this project"
					: "Connect GitHub before deploying"
			}
			actions={
				!editing ? (
					<span className="inline">
						{installed && (
							<Button size="sm" onClick={() => setEditing(true)}>
								{repository ? "Change" : "Connect"}
							</Button>
						)}
					</span>
				) : undefined
			}
		>
			{!editing ? (
				repository ? (
					<span className="inline">
						<code>{repository}</code>
						<span className="muted">
							{directory && directory !== "."
								? `in ${directory}`
								: "at the root"}
						</span>
					</span>
				) : (
					<span className="small muted">
						{installed
							? "Connect a repository to deploy from the workspace and to give pull requests previews."
							: "Connect GitHub under Workspace, Connections first."}
					</span>
				)
			) : (
				<form
					className="form"
					onSubmit={(e) => {
						e.preventDefault();
						void run(
							() =>
								registry.setProjectRepository({
									project,
									repository: chosen,
									directory: dir,
								}),
							// Pointing a project at another source changes what deploys and leaves old previews: say so.
							(saved) =>
								saved.sourceChange?.summary ?? `${chosen} connected`,
						);
					}}
				>
					<div className="row">
						<RepositoryFields choice={choice} directoryRequired />
						<Button tone="primary" type="submit" disabled={busy || !chosen}>
							Save
						</Button>
						<Button tone="ghost" onClick={() => setEditing(false)}>
							Cancel
						</Button>
					</div>
				</form>
			)}
		</Card>
	);
}
