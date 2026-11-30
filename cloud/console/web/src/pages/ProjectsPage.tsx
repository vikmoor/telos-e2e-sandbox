import { useEffect, useState } from "react";
import { registry } from "~telos/browser";
import { href } from "../router.ts";
import { ago, Button, Card, Empty, Page, Pill, Show, useLoad, when } from "../ui.tsx";
import { runsOn } from "../words.ts";
import "./projects-dashboard.css";

type Environment = Awaited<ReturnType<typeof registry.listEnvironments>>["environments"][number];

function defaultEnvironment(environments: readonly Environment[]) {
	return environments.find(({ name }) => name === "production") ??
		environments.find(({ name }) => name === "prod") ??
		environments[0];
}

export function OpenProject({ project }: { readonly project: string }) {
	const [loaded, reload] = useLoad(() => registry.listEnvironments({ project }), [project]);
	useEffect(() => {
		if (loaded.state !== "ready") return;
		const environment = defaultEnvironment(loaded.value.environments);
		location.replace(
			environment ? href.environment(project, environment.name) : href.project(project),
		);
	}, [loaded, project]);
	return (
		<Page title={project}>
			<Show of={loaded} skeleton={2}>{() => null}</Show>
			{loaded.state === "error" && (
				<div className="inline">
					<Button onClick={reload}>Retry</Button>
					<a href={href.project(project)}>Browse environments</a>
				</div>
			)}
		</Page>
	);
}

/** One project with its environments laid out, so the front page already answers "where is it and is it up". */
function ProjectCard({
	project,
	repository,
	removing,
	view,
}: {
	readonly project: string;
	readonly repository?: string | undefined;
	/** Being removed since then: its name is reserved and nothing new starts for it. */
	readonly removing?: string | undefined;
	readonly view: "grid" | "list";
}) {
	const [environments] = useLoad(() => registry.listEnvironments({ project }), [project]);
	if (view === "grid") {
		const entries = environments.state === "ready" ? environments.value.environments : [];
		const environment = defaultEnvironment(entries);
		const release = environment?.current;
		const resources = release
			? [
					["Runtime", release.runtimes.length],
					["Web app", release.webApps.length],
					["Database", release.databases.length],
				].filter(([, count]) => count !== 0)
			: [];
		return (
			<a className="project-preview" href={href.openProject(project)}>
				<div className="project-preview-heading">
					<div>
						<h2>{project}</h2>
						{removing ? (
							<span className="small muted" title={when(removing)}>
								Removal started {ago(removing)}
							</span>
						) : (
							repository && <span className="small muted">{repository}</span>
						)}
					</div>
					{removing && <Pill tone="warn">Being removed</Pill>}
					<span className="project-preview-arrow" aria-hidden="true">↗</span>
				</div>
				<div className="project-preview-stack">
					{resources.length > 0 ? (
						<ul className="project-preview-counts" aria-label="What is deployed">
							{resources.map(([label, count]) => (
								<li key={label}>
									<strong>{count}</strong>
									<span>{label}{count === 1 ? "" : "s"}</span>
								</li>
							))}
						</ul>
					) : (
						<span className="small muted">
							{environments.state === "loading" ? "Loading environment…" :
								environments.state === "error" ? "Environment details unavailable" :
								release ? "Nothing deployed is recorded" :
								environment ? "No active deployment" : "No environments yet"}
						</span>
					)}
				</div>
				{environment && (
					<div className="project-preview-footer">
						<span>{environment.name}</span>
						{release && <Pill tone="ok" title={when(release.deployedAt)}>Deployed</Pill>}
						{entries.length > 1 && <span className="muted">{entries.length} environments</span>}
					</div>
				)}
			</a>
		);
	}
	return (
		<Card
			title={
				<>
					<a href={href.openProject(project)}>{project}</a>
					{removing && (
						<>
							{" "}
							<Pill tone="warn">Being removed</Pill>
						</>
					)}
				</>
			}
			hint={
				removing ? (
					<span title={when(removing)}>
						Removal started {ago(removing)}; it finishes on its own. Nothing new
						starts for it, and its name is free once it has.
					</span>
				) : repository ? (
					<span className="mono">{repository}</span>
				) : undefined
			}
			flush
		>
			<Show of={environments} skeleton={2}>
				{({ environments }) => {
					if (environments.length === 0)
						return (
							<Empty>
								Nothing yet. <a href={href.project(project, "environments")}>Add an environment</a>{" "}
								to get started.
							</Empty>
						);
					return (
						<ul className="project-environment-list" aria-label={`Environments for ${project}`}>
							{environments.map((environment) => (
								<li key={environment.name}>
									<div>
										<a href={href.environment(project, environment.name)}>
											<strong>{environment.name}</strong>
										</a>
										{environment.current && (
											<span className="small muted"> · {runsOn(environment.current.provider)}</span>
										)}
										{environment.url && (
											<a className="project-endpoint" href={environment.url} target="_blank" rel="noreferrer">
												{environment.url.replace(/^https?:\/\//u, "")} ↗
											</a>
										)}
									</div>
									<div className="project-environment-status">
										{environment.current ? (
											<Pill tone="ok" title={when(environment.current.deployedAt)}>
												Deployed {ago(environment.current.deployedAt)}
											</Pill>
										) : <Pill>Not deployed</Pill>}
										{environment.previews > 0 && (
											<a href={href.environment(project, environment.name, "previews")}>
												<Pill tone="accent">
													{environment.previews} preview{environment.previews === 1 ? "" : "s"}
												</Pill>
											</a>
										)}
									</div>
								</li>
							))}
						</ul>
					);
				}}
			</Show>
		</Card>
	);
}

export function ProjectsPage() {
	const [projects, reloadProjects] = useLoad(() => registry.listProjects(), []);
	const [view, setView] = useState<"grid" | "list">("grid");
	const [sort, setSort] = useState("name");
	return (
		<Page
			title="Projects"
			actions={
				<a className="btn primary" href={href.newProject()}>
					<span aria-hidden="true">+</span> New project
				</a>
			}
		>
			<Show of={projects}>
				{({ projects }) => {
					// A recovered project's record was lost, creation time with it: it sorts as the oldest.
					const created = (project: (typeof projects)[number]) =>
						project.recovered ? "" : project.createdAt;
					const ordered = [...projects].sort((left, right) => {
						const byName = left.name.localeCompare(right.name);
						if (sort !== "newest") return byName;
						return created(right).localeCompare(created(left)) || byName;
					});
					return (
						<div className="projects-dashboard">
							<div className="projects-toolbar">
								<span>{projects.length} {projects.length === 1 ? "project" : "projects"}</span>
								{projects.length > 0 && (
									<>
										<label className="projects-sort">
											Sort by
											<select value={sort} onChange={(event) => setSort(event.currentTarget.value)}>
												<option value="name">Name</option>
												<option value="newest">Newest</option>
											</select>
										</label>
										<div className="projects-view" role="group" aria-label="Project layout">
											<button type="button" aria-pressed={view === "grid"} onClick={() => setView("grid")}>Grid</button>
											<button type="button" aria-pressed={view === "list"} onClick={() => setView("list")}>List</button>
										</div>
									</>
								)}
							</div>
							{ordered.length ? (
								<div className="project-cards" data-view={view}>
									{ordered.map((project) => (
										<ProjectCard
											key={project.name}
											project={project.name}
											repository={project.recovered ? undefined : project.repository}
											removing={
												project.recovered || project.lifecycle.state !== "forgetting"
													? undefined
													: project.lifecycle.since
											}
											view={view}
										/>
									))}
								</div>
							) : (
								<div className="projects-empty">
									<h2>Create your first project</h2>
									<p>Connect a GitHub repository or deploy with the Telos CLI to get started.</p>
									<a className="btn" href={href.newProject()}>Create project</a>
								</div>
							)}
						</div>
					);
				}}
			</Show>
			{projects.state === "error" && (
				<Button onClick={reloadProjects}>Retry projects</Button>
			)}
		</Page>
	);
}
