import { useState } from "react";
import { readPlacement } from "telos/platform/placement";
import type { Connections } from "./connections.ts";
import { EnvironmentDomains } from "./EnvironmentDomains.tsx";
import { registry } from "~telos/browser";
import { href, navigateHash } from "../router.ts";
import {
	Button,
	Card,
	Confirm,
	Field,
	Show,
	useAction,
	useLoad,
} from "../ui.tsx";

export type ConfigDocument = NonNullable<
	Awaited<ReturnType<typeof registry.getConfig>>["config"]
>;
export type EnvironmentSpec = ConfigDocument["environments"][string];
/** The form for adding an environment to a project. */
export function NewEnvironment({
	project,
	onCancel,
	onSaved,
}: {
	readonly project: string;
	readonly onCancel: () => void;
	readonly onSaved: (name: string) => void;
}) {
	const [loaded] = useLoad(() => registry.getConfig({ project }), [project]);
	const [inventory] = useLoad(() => registry.listWorkspaceConnections(), []);
	const { run, busy } = useAction();
	return (
		<Show of={loaded}>
			{({ revision, problems }) =>
				problems.length ? (
					<ConfigProblems problems={problems} />
				) : (
					<EnvironmentForm
						name=""
						spec={undefined}
						connections={
							inventory.state === "ready" ? inventory.value.connections : []
						}
						busy={busy}
						onCancel={onCancel}
						onSave={(name, next) =>
							void run(async () => {
								await registry.saveEnvironment({
									project,
									environment: name,
									spec: next,
									revision,
									create: true,
								});
								onSaved(name);
							}, "Environment settings saved")
						}
					/>
				)
			}
		</Show>
	);
}

/** An environment's settings: what it follows and runs on, its domains, and its removal. */
export function EnvironmentSettings({
	project,
	environment,
}: {
	readonly project: string;
	readonly environment: string;
}) {
	const [loaded, reload] = useLoad(
		() => registry.getConfig({ project }),
		[project, environment],
	);
	const [inventory] = useLoad(() => registry.listWorkspaceConnections(), []);
	const [editing, setEditing] = useState(false);
	const { run, busy } = useAction(reload);
	return (
		<Show of={loaded}>
			{({ config, revision, problems }) => {
				const spec = config?.environments[environment];
				if (problems.length) return <ConfigProblems problems={problems} />;
				if (editing)
					return (
						<EnvironmentForm
							name={environment}
							spec={spec}
							connections={
								inventory.state === "ready" ? inventory.value.connections : []
							}
							busy={busy}
							onCancel={() => setEditing(false)}
							onSave={(name, next) =>
								void run(async () => {
									await registry.saveEnvironment({
										project,
										environment: name,
										spec: next,
										revision,
										create: false,
									});
									setEditing(false);
								}, "Environment settings saved")
							}
						/>
					);
				if (!spec)
					return (
						<Card title="Environment settings">
							<p>Create this branch environment in the console to deploy it.</p>
							<Button onClick={() => setEditing(true)}>
								Configure environment
							</Button>
						</Card>
					);
				const runsOn = readPlacement(spec.provider);
				return (
					<>
						<Card
							title="Environment settings"
							actions={
								<Button size="sm" onClick={() => setEditing(true)}>
									Edit
								</Button>
							}
						>
							<dl className="activity-details">
								<dt>Git branch</dt>
								<dd>{spec.branch}</dd>
								<dt>Deploys</dt>
								<dd>
									{spec.deploy === "on-push"
										? "Automatically on push"
										: "On request"}
								</dd>
								<dt>Runs on</dt>
								<dd>
									{runsOn?.provider ?? "aws"} · {runsOn?.region ?? ""} ·{" "}
									{runsOn?.connection ?? "Workspace account"}
								</dd>
								<dt>PR previews</dt>
								<dd>
									{spec.previews
										? `Enabled · ${spec.previews.ttl ?? "7d"}`
										: "Off"}
								</dd>
							</dl>
							{spec.previews && (
								<div className="section">
									<p>
										Protect this branch with required GitHub reviews and Telos
										approval. Existing repository rules stay in place.
									</p>
									<Button
										disabled={busy}
										onClick={() =>
											void run(
												() =>
													registry.protectEnvironment({
														project,
														environment,
													}),
												"Branch protection enabled",
											)
										}
									>
										Enable branch protection
									</Button>
								</div>
							)}
							<details className="application-advanced">
								<summary>Remove environment</summary>
								<p>
									Turn off automatic deployments and close this environment's
									pull requests first. Removing resources deletes the deployed
									infrastructure and its data. Configuration can be removed
									after cleanup finishes.
								</p>
								<Confirm
									label="Remove deployed resources"
									onConfirm={() =>
										void run(async () => {
											await registry.destroyEnvironment({
												project,
												environment,
											});
											navigateHash(href.environment(project, environment, "deploys"));
										}, "Removal queued")
									}
								/>
								<Confirm
									label="Remove configuration"
									onConfirm={() =>
										void run(async () => {
											await registry.removeEnvironmentConfiguration({
												project,
												environment,
												revision,
											});
											navigateHash(href.project(project));
										}, "Configuration removed")
									}
								/>
							</details>
						</Card>
						<EnvironmentDomains
							key={revision}
							spec={spec}
							connections={
								inventory.state === "ready" ? inventory.value.connections : []
							}
							connectionsReady={inventory.state === "ready"}
							busy={busy}
							onSave={(next) =>
								run(
									() =>
										registry.saveEnvironment({
											project,
											environment,
											spec: next,
											revision,
										}),
									"Domains saved for the next deploy",
								)
							}
						/>
					</>
				);
			}}
		</Show>
	);
}

/** Shown in place of the settings when the project's stored configuration does not read cleanly. */
function ConfigProblems({ problems }: { readonly problems: readonly string[] }) {
	return (
		<Card title="Settings need attention">
			{problems.map((p) => (
				<p key={p}>{p}</p>
			))}
		</Card>
	);
}

export function EnvironmentForm({
	title,
	name: initialName,
	spec,
	connections,
	busy,
	onCancel,
	onSave,
}: {
	readonly title?: string;
	readonly name: string;
	readonly spec: EnvironmentSpec | undefined;
	readonly connections: Connections;
	readonly busy: boolean;
	readonly onCancel: () => void;
	readonly onSave: (name: string, spec: EnvironmentSpec) => void;
}) {
	const [name, setName] = useState(initialName);
	const [branch, setBranch] = useState(spec?.branch ?? "main");
	const options = spec?.provider.aws ?? {};
	const [region, setRegion] = useState(String(options.region ?? "us-east-1"));
	const [provider, setProvider] = useState(String(options.connection ?? ""));
	const [automatic, setAutomatic] = useState(spec?.deploy === "on-push");
	const [previews, setPreviews] = useState(spec ? !!spec.previews : true);
	const [ttl, setTtl] = useState(spec?.previews?.ttl ?? "7d");
	const [data, setData] = useState<"fresh" | "fork">(
		// A new preview setup starts fresh; one saved without a choice forks, which is what the deploy does.
		spec?.previews ? (spec.previews.data ?? "fork") : "fresh",
	);
	const [max, setMax] = useState(String(spec?.previews?.max ?? 5));
	return (
		<Card
			title={title ?? (initialName ? `Edit ${initialName}` : "New environment")}
		>
			<form
				className="form"
				onSubmit={(event) => {
					event.preventDefault();
					const { previews: _previews, deploy: _deploy, ...rest } = spec ?? {};
					const { connection: _connection, ...providerOptions } = options;
					const previewOptions = spec?.previews ?? {};
					onSave(name, {
						...rest,
						provider: {
							aws: {
								...providerOptions,
								region,
								...(provider ? { connection: provider } : {}),
							},
						},
						branch: branch.trim(),
						deploy: automatic ? "on-push" : "manual",
						...(previews
							? { previews: { ...previewOptions, ttl, data, max: Number(max) } }
							: {}),
					});
				}}
			>
				<div className="row">
					<Field label="Environment name">
						<input
							className="input"
							required
							pattern="[a-z][a-z0-9-]*"
							value={name}
							disabled={!!initialName}
							onChange={(e) => setName(e.target.value)}
							placeholder="production"
						/>
					</Field>
					<Field
						label="Git branch"
						help="The exact repository branch this environment follows"
					>
						<input
							className="input mono"
							required
							value={branch}
							onChange={(e) => setBranch(e.target.value)}
							placeholder="main"
						/>
					</Field>
				</div>
				<div className="row">
					<Field label="AWS connection">
						<select
							className="input"
							value={provider}
							onChange={(e) => setProvider(e.target.value)}
						>
							<option value="">Workspace account</option>
							{connections
								.filter((c) => c.provider === "aws" && c.status === "verified")
								.map((c) => (
									<option key={c.id} value={c.id}>
										{c.label ?? c.id}
									</option>
								))}
						</select>
					</Field>
					<Field label="Region">
						<input
							className="input"
							required
							pattern="[a-z][a-z0-9-]+"
							value={region}
							onChange={(e) => setRegion(e.target.value)}
						/>
					</Field>
				</div>
				<p className="small muted">
					The application runs on this connection by default. Change where an
					individual runtime or web app runs from Overview. Manage connections
					in the workspace.
				</p>
				<label className="inline">
					<input
						type="checkbox"
						checked={automatic}
						onChange={(e) => setAutomatic(e.target.checked)}
					/>
					Deploy when this branch changes
				</label>
				<label className="inline">
					<input
						type="checkbox"
						checked={previews}
						onChange={(e) => setPreviews(e.target.checked)}
					/>
					Create previews for pull requests into this branch
				</label>
				{previews && (
					<div className="row">
						<Field label="Preview lifetime">
							<input
								className="input"
								value={ttl}
								required
								pattern="[1-9][0-9]*[hd]"
								onChange={(e) => setTtl(e.target.value)}
							/>
						</Field>
						<Field label="Preview databases">
							<select
								className="input"
								value={data}
								onChange={(e) => setData(e.target.value as "fresh" | "fork")}
							>
								<option value="fresh">Fresh, isolated databases</option>
								<option value="fork">Fork this environment's databases</option>
							</select>
						</Field>
						<Field label="Maximum previews">
							<input
								className="input"
								type="number"
								min={1}
								required
								value={max}
								onChange={(e) => setMax(e.target.value)}
							/>
						</Field>
					</div>
				)}
				<span className="inline">
					<Button tone="primary" type="submit" disabled={busy}>
						Save environment
					</Button>
					<Button tone="ghost" onClick={onCancel}>
						Cancel
					</Button>
				</span>
			</form>
		</Card>
	);
}
