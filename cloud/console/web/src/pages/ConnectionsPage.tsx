import { type ReactNode, useEffect, useRef, useState } from "react";
import { registry } from "~telos/browser";
import { navigateHash } from "../router.ts";
import { Button, Page, Show, useLoad } from "../ui.tsx";
import { regionName } from "./accountRegions.ts";
import { ApiKeyConnection } from "./ApiKeyConnection.tsx";
import {
	AddAwsConnection,
	awsStatus,
	ManageAwsConnection,
} from "./AwsConnection.tsx";
import { Dialog } from "../Dialog.tsx";
import { ConnectionRow } from "./ConnectionRow.tsx";
import {
	type Connection,
	displayName,
	type ProviderChoice,
} from "./connections.ts";
import { GitHubConnection, githubRowLabel } from "./GitHubConnection.tsx";
import { ProviderIcon } from "./ProviderIcon.tsx";
import {
	ManageWorkspaceAws,
	type WorkspaceAws,
	WorkspaceAwsRow,
} from "./WorkspaceAws.tsx";

type Modal =
	| { readonly mode: "pick" }
	| { readonly mode: "workspace-aws"; readonly workspace: WorkspaceAws }
	| { readonly mode: "github" }
	| { readonly mode: "add-aws" }
	| { readonly mode: "aws"; readonly id: string; readonly freshUrl?: string }
	| {
			readonly mode: "api-key";
			readonly provider: ProviderChoice;
			readonly connection?: Connection;
	  };

/** Everything the workspace connects to, one list: the host account, other AWS accounts, API keys, and GitHub. */
export function ConnectionsPage({
	callback = false,
	openGitHub = false,
}: {
	readonly callback?: boolean;
	readonly openGitHub?: boolean;
}) {
	const [workspace, reloadWorkspace] = useLoad(
		() => registry.workspaceAws(),
		[],
	);
	const [inventory, reload] = useLoad(
		() => registry.listWorkspaceConnections(),
		[],
	);
	const [modal, setModal] = useState<Modal | null>(() =>
		callback || openGitHub ? { mode: "github" } : null,
	);
	useEffect(() => {
		if (callback || openGitHub) setModal({ mode: "github" });
	}, [callback, openGitHub]);
	const pending =
		inventory.state === "ready" &&
		inventory.value.connections.some(
			(c) => c.status === "pending" || c.status === "failed",
		);
	useEffect(() => {
		if (!pending) return;
		const timer = setTimeout(reload, 5000);
		return () => clearTimeout(timer);
	}, [inventory, pending, reload]);
	useEffect(() => {
		window.addEventListener("focus", reload);
		return () => window.removeEventListener("focus", reload);
	}, [reload]);
	const addButton = useRef<HTMLDivElement>(null);
	const done = () => {
		setModal(null);
		reload();
		addButton.current?.querySelector("button")?.focus();
	};
	const pick = () => setModal({ mode: "pick" });
	const close = () => setModal(null);
	const connections =
		inventory.state === "ready" ? inventory.value.connections : [];
	const providers =
		inventory.state === "ready" ? inventory.value.providers : [];
	const github = connections.find((c) => c.id === "github");
	const providerOf = (id: string) => providers.find((p) => p.id === id);
	const manageApiKey = (connection: Connection) => ({
		label: `Manage ${displayName(connection)}`,
		text: "Manage",
		onClick: () => {
			const provider = providerOf(connection.provider);
			if (provider) setModal({ mode: "api-key", provider, connection });
		},
	});
	const current =
		modal?.mode === "aws"
			? connections.find((c) => c.id === modal.id)
			: undefined;
	return (
		<Page
			title="Connections"
			crumbs={[{ label: "Workspace" }]}
			sub="The platforms your projects connect to."
			actions={
				<div ref={addButton}>
					<Button tone="primary" onClick={pick}>
						+ Add connection
					</Button>
				</div>
			}
		>
			<div className="integration-list">
				<ConnectionSection
					title="Connections"
					count={
						inventory.state === "ready"
							? connections.filter((c) => c.provider !== "github").length +
								(workspace.state === "ready" && workspace.value.workspace
									? 1
									: 0)
							: undefined
					}
				>
					<Show of={workspace}>
						{({ workspace }) =>
							workspace ? (
								<WorkspaceAwsRow
									workspace={workspace}
									onManage={() =>
										setModal({ mode: "workspace-aws", workspace })
									}
								/>
							) : null
						}
					</Show>
					{workspace.state === "error" && (
						<div className="connection-retry">
							<Button size="sm" onClick={reloadWorkspace}>
								Retry workspace AWS
							</Button>
						</div>
					)}
					<Show of={inventory}>
						{({ connections }) => {
							const rows = connections.filter((c) => c.provider !== "github");
							return rows.length ? (
								rows.map((connection) =>
									connection.status === "invalid" ? (
										<ConnectionRow
											key={connection.id}
											kind={connection.provider}
											status={{ tone: "bad", label: "Unusable" }}
											action={
												providerOf(connection.provider)?.authentication ===
												"api-key"
													? manageApiKey(connection)
													: undefined
											}
										>
											<strong>{displayName(connection)}</strong>
											<span>{connection.problem}</span>
										</ConnectionRow>
									) : connection.credential.type === "assume-role" ? (
										<ConnectionRow
											key={connection.id}
											kind="aws"
											status={awsStatus(connection.status)}
											action={{
												label: `Manage AWS ${connection.name}`,
												text:
													connection.status === "verified"
														? "Manage"
														: "Finish setup",
												onClick: () =>
													setModal({ mode: "aws", id: connection.id }),
											}}
										>
											<strong>{connection.label ?? connection.name}</strong>
											<span>
												AWS ·{" "}
												{connection.aws?.accountId ?? "Account ID pending"}
											</span>
											{connection.aws && (
												<span title={regionName(connection.aws.region)}>
													{connection.aws.region}
												</span>
											)}
										</ConnectionRow>
									) : (
										<ConnectionRow
											key={connection.id}
											kind={connection.provider}
											status={{ tone: "ok", label: "Connected" }}
											action={manageApiKey(connection)}
										>
											<strong>{displayName(connection)}</strong>
											<span>
												{providerOf(connection.provider)?.label ??
													connection.provider}
												{connection.name
													? ` · ${connection.name}`
													: " · Default"}
											</span>
										</ConnectionRow>
									),
								)
							) : (
								<p className="connection-group-empty">
									Add another connection to use it across your projects.
								</p>
							);
						}}
					</Show>
					{inventory.state === "error" && (
						<div className="connection-retry">
							<Button size="sm" onClick={reload}>
								Retry
							</Button>
						</div>
					)}
				</ConnectionSection>
				<ConnectionSection title="Source control" count={undefined}>
					<Show of={inventory}>
						{() => (
							<ConnectionRow
								kind="github"
								status={
									github?.github?.app
										? github.status === "verified"
											? { tone: "ok", label: "Connected" }
											: { tone: "warn", label: "Setup pending" }
										: undefined
								}
								action={{
									label: githubRowLabel(github),
									text: githubRowLabel(github),
									onClick: () => setModal({ mode: "github" }),
								}}
							>
								<strong>GitHub</strong>
								<span>
									{github?.github?.installation?.account ??
										github?.github?.app?.owner ??
										"Deploy from repositories and create pull request previews."}
								</span>
							</ConnectionRow>
						)}
					</Show>
				</ConnectionSection>
			</div>
			{modal?.mode === "workspace-aws" && (
				<ManageWorkspaceAws
					initial={modal.workspace}
					onClose={close}
					onChange={reloadWorkspace}
				/>
			)}
			{modal?.mode === "pick" && (
				<Dialog
					title="Add connection"
					subtitle="Choose a provider to connect."
					busy={false}
					dirty={false}
					onClose={close}
				>
					{() => (
						<div className="integration-modal-body provider-picker">
							{providers
								.filter((provider) => provider.id !== "github")
								.map((provider) => (
									<button
										type="button"
										className="provider-choice"
										key={provider.id}
										onClick={() =>
											setModal(
												provider.id === "aws"
													? { mode: "add-aws" }
													: { mode: "api-key", provider },
											)
										}
									>
										<ProviderIcon kind={provider.id} />
										<span>
											<strong>{provider.label}</strong>
											<span className="provider-resources">
												{provider.capabilities.map((capability) => (
													<span key={capability}>
														{resourceLabels[capability] ?? capability}
													</span>
												))}
											</span>
										</span>
										<span aria-hidden="true">→</span>
									</button>
								))}
							<h3 className="connection-picker-label">Source control</h3>
							<button
								type="button"
								className="provider-choice"
								onClick={() => setModal({ mode: "github" })}
							>
								<ProviderIcon kind="github" />
								<span>
									<strong>GitHub</strong>
									<span className="provider-resources">
										<span>Repositories</span>
										<span>Pull requests</span>
									</span>
								</span>
								<span aria-hidden="true">→</span>
							</button>
						</div>
					)}
				</Dialog>
			)}
			{modal?.mode === "github" && (
				<GitHubConnection
					callback={callback}
					connection={github}
					onChange={reload}
					onBack={!github?.github?.app && !callback ? pick : undefined}
					onClose={() => {
						close();
						if (openGitHub) navigateHash("#/workspace/connections");
					}}
				/>
			)}
			{modal?.mode === "add-aws" && (
				<AddAwsConnection
					names={connections
						.filter((c) => c.provider === "aws")
						.map((c) => c.name ?? "")}
					onBack={pick}
					onClose={close}
					onCreated={(id, url) => {
						setModal({ mode: "aws", id, ...(url ? { freshUrl: url } : {}) });
						reload();
					}}
				/>
			)}
			{modal?.mode === "aws" && current && (
				<ManageAwsConnection
					key={current.id}
					connection={current}
					freshUrl={modal.freshUrl}
					onChange={reload}
					onDone={done}
					onClose={close}
				/>
			)}
			{modal?.mode === "api-key" && (
				<ApiKeyConnection
					key={modal.connection?.id ?? modal.provider.id}
					provider={modal.provider}
					connection={modal.connection}
					connections={connections}
					onBack={modal.connection ? undefined : pick}
					onClose={close}
					onDone={done}
				/>
			)}
		</Page>
	);
}

function ConnectionSection({
	title,
	count,
	children,
}: {
	readonly title: string;
	readonly count: number | undefined;
	readonly children: ReactNode;
}) {
	return (
		<section className="connection-group" aria-label={title}>
			<div className="integration-list-head">
				<h2>
					{title}
					{count !== undefined && (
						<span className="integration-count">{count}</span>
					)}
				</h2>
			</div>
			{children}
		</section>
	);
}

const resourceLabels: Readonly<Record<string, string>> = {
	runtime: "Compute",
	database: "Databases",
	webApp: "Web apps",
	dns: "DNS",
	email: "Email",
	source: "Repositories",
};
