import { useEffect, useState } from "react";
import { ApiError } from "telos/browser";
import { registry } from "~telos/browser";
import { href, navigateHash } from "../router.ts";
import { Button, Card, Field, Page, Show, useAction, useLoad } from "../ui.tsx";
import { usable } from "./connections.ts";
import { EnvironmentForm, type EnvironmentSpec } from "./EnvironmentConfig.tsx";
import { RepositoryFields, useRepositoryChoice } from "./RepositoryChoice.tsx";

/**
 * Create a project in the workspace: say where its code lives, name it,
 * give it a first environment, and optionally deploy that environment right
 * away. A project can also start without a repository: it then only holds
 * resources until one is connected.
 */
export function NewProjectPage() {
	const [connections] = useLoad(() => registry.listWorkspaceConnections(), []);
	const installed =
		connections.state === "ready" &&
		connections.value.connections.some(
			(c) => c.id === "github" && c.status === "verified",
		);
	const choice = useRepositoryChoice(installed);
	const { repository, directory, owner, repo } = choice;
	const [name, setName] = useState("");
	const [detected, setDetected] = useState<string | null>(null);
	const [deployNow, setDeployNow] = useState(false);
	const [environment, setEnvironment] = useState<{
		name: string;
		spec: EnvironmentSpec;
	} | null>(null);
	const [created, setCreated] = useState(false);
	const [bare, setBare] = useState(false);
	const [problems, setProblems] = useState<readonly string[]>([]);
	const { run, busy } = useAction();
	// The name comes from the code when it can.
	useEffect(() => {
		if (!installed || !owner || !repo) return;
		let live = true;
		registry
			.detectProject({ owner, name: repo, directory })
			.then((result) => {
				if (!live) return;
				setDetected(result.name);
				if (result.name) setName(result.name);
			})
			.catch(() => setDetected(null));
		return () => {
			live = false;
		};
	}, [installed, owner, repo, directory]);
	const usableConnections =
		connections.state === "ready"
			? connections.value.connections.filter(usable)
			: [];

	const create = () =>
		void run(async () => {
			setProblems([]);
			if (!created) {
				await registry.createProject({ name, repository, directory });
				setCreated(true);
			}
			if (environment) {
				try {
					const { revision } = await registry.getConfig({ project: name });
					await registry.saveEnvironment({
						project: name,
						environment: environment.name,
						spec: environment.spec,
						revision,
						create: true,
					});
				} catch (error) {
					if (error instanceof ApiError && error.code === "invalidConfig") {
						setProblems(
							(error.details as string[] | undefined) ?? [error.message],
						);
						throw new Error(
							"Project created, but its environment was not saved; see the problems above",
						);
					}
					throw error;
				}
				await registry.readRequirements({
					project: name,
					environment: environment.name,
				});
				if (deployNow && installed && repository)
					try {
						await registry.deployEnvironment({
							project: name,
							environment: environment.name,
						});
					} catch (error) {
						// Created, and not deployable yet: go to it, where its canvas says what to finish.
						if (error instanceof ApiError && error.code === "notReady") {
							navigateHash(href.environment(name, environment.name, "overview"));
							throw new Error(
								`${name} created, not deployed yet: ${error.message}`,
							);
						}
						throw error;
					}
			}
			navigateHash(
				environment && deployNow && installed && repository
					? href.environment(name, environment.name, "deploys")
					: environment
						? href.environment(name, environment.name, "overview")
						: href.project(name, "environments"),
			);
		}, `${name} created`);

	if (bare)
		return (
			<Page
				title="New project"
				crumbs={[{ label: "Projects", href: href.projects() }, { label: "New" }]}
			>
				<Card title="Project without a repository">
					<form
						className="form"
						onSubmit={(event) => {
							event.preventDefault();
							void run(async () => {
								await registry.createProject({ name });
								navigateHash(href.project(name, "new-environment"));
							}, `${name} created`);
						}}
					>
						<p>
							This project holds resources, such as databases, and nothing else
							yet. You can connect a repository later under Project settings to
							deploy an application that uses them.
						</p>
						<Field
							label="Name"
							help="Lowercase letters, digits, and dashes. If an application will be connected later, use the name its telos.app.ts declares."
						>
							<input
								className="input"
								value={name}
								autoFocus
								disabled={busy}
								onChange={(e) => setName(e.target.value)}
								pattern="[a-z][a-z0-9\-]*"
								title="Lowercase letters, digits, and dashes, starting with a letter"
								placeholder="shop"
								required
							/>
						</Field>
						<span className="inline">
							<Button tone="primary" type="submit" disabled={busy || !name}>
								{busy ? "Creating…" : "Create project"}
							</Button>
							<Button
								tone="ghost"
								disabled={busy}
								onClick={() => setBare(false)}
							>
								Choose a repository instead
							</Button>
						</span>
					</form>
				</Card>
			</Page>
		);
	return (
		<Page
			title="New project"
			crumbs={[{ label: "Projects", href: href.projects() }, { label: "New" }]}
		>
			{problems.length > 0 && (
				<div className="notice error" style={{ marginBottom: "1rem" }}>
					<strong>Not saved.</strong>
					<ul style={{ margin: "0.3rem 0 0 1rem" }}>
						{problems.map((p) => (
							<li key={p}>{p}</li>
						))}
					</ul>
				</div>
			)}
			<Card
				title="1. Code"
				hint={
					installed
						? "Which repository and directory hold it"
						: "Connect GitHub under Workspace, Connections to pick a repository"
				}
				actions={
					!created ? (
						<Button size="sm" onClick={() => setBare(true)}>
							Start without a repository
						</Button>
					) : undefined
				}
			>
				<Show of={connections} skeleton={2}>
					{() => (
						<div className="form" style={{ maxWidth: "48rem" }}>
							{installed && (
								<div className="row">
									<RepositoryFields choice={choice} disabled={created} />
								</div>
							)}
							<Field
								label="Name"
								help={
									detected
										? `Read from telos.app.ts: ${detected}`
										: "lowercase, as telos.app.ts declares it"
								}
							>
								<input
									className="input"
									value={name}
									disabled={created}
									onChange={(e) => setName(e.target.value)}
									pattern="[a-z][a-z0-9\-]*"
									placeholder="shop"
									required
								/>
							</Field>
						</div>
					)}
				</Show>
			</Card>
			<div className="section" />
			{environment ? (
				<Card
					title="2. First environment"
					hint={`${environment.name}: saved with the project`}
					actions={
						<Button size="sm" tone="ghost" onClick={() => setEnvironment(null)}>
							Change
						</Button>
					}
				>
					<span className="small muted">
						Where it runs and its previews can be changed later under the
						environment's settings.
					</span>
				</Card>
			) : (
				<EnvironmentForm
					title="2. First environment"
					name=""
					spec={undefined}
					connections={usableConnections}
					busy={busy}
					onCancel={() => undefined}
					onSave={(envName, spec) => setEnvironment({ name: envName, spec })}
				/>
			)}
			<div className="section" />
			<Card title="3. Create">
				<div className="form">
					{installed && repository && environment && (
						<label className="inline">
							<input
								type="checkbox"
								checked={deployNow}
								onChange={(e) => setDeployNow(e.target.checked)}
							/>{" "}
							Deploy {environment.name} now from{" "}
							{environment.spec.branch ?? "the default branch"}
						</label>
					)}
					{!environment && (
						<span className="small muted">
							Save a first environment above, or create the project with none
							and add one later.
						</span>
					)}
					<span className="inline">
						<Button
							tone="primary"
							disabled={busy || !name || !installed || !repository}
							onClick={create}
						>
							Create project
						</Button>
						<Button
							tone="ghost"
							onClick={() => {
								navigateHash(href.projects());
							}}
						>
							Cancel
						</Button>
					</span>
				</div>
			</Card>
		</Page>
	);
}
