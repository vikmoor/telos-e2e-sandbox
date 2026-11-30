import { useEffect, useRef, useState } from "react";
import { registry } from "~telos/browser";
import { currentHash, href, replaceHash } from "../router.ts";
import { describe, isUnauthorized, signOut } from "../session.ts";
import { Button, Field, Pill, Show, useLoad, useToast } from "../ui.tsx";
import { Dialog } from "../Dialog.tsx";
import type { Connection } from "./connections.ts";
import { ProviderIcon } from "./ProviderIcon.tsx";

export function githubRowLabel(connection: Connection | undefined): string {
	if (connection?.status === "verified") return "Manage";
	return connection?.github?.app ? "Finish setup" : "Connect GitHub";
}

function clearCallback() {
	if (location.pathname === "/github/callback" || currentHash().startsWith("#/github/callback")) {
		replaceHash(href.connections());
	}
}

/** Keep a manifest exchange single-flight when React replays effects in development. */
const completions = new Map<string, Promise<unknown>>();
function complete(code: string) {
	let pending = completions.get(code);
	if (!pending) {
		pending = registry.githubComplete({ code });
		completions.set(code, pending);
		void pending.catch(() => completions.delete(code));
	}
	return pending;
}

/**
 * GitHub as a connection: create the private GitHub App through the
 * manifest flow, wait for it to be installed on repositories, then show
 * what it reaches and which projects use it.
 */
export function GitHubConnection({
	callback = false,
	connection,
	onClose,
	onBack,
	onChange,
}: {
	readonly callback?: boolean;
	readonly connection: Connection | undefined;
	readonly onClose: () => void;
	readonly onBack?: (() => void) | undefined;
	readonly onChange: () => void;
}) {
	const [projects, reloadProjects] = useLoad(() => registry.listProjects(), []);
	const [organization, setOrganization] = useState("");
	const [busy, setBusy] = useState(callback);
	const [error, setError] = useState<string | null>(null);
	const [disconnecting, setDisconnecting] = useState(false);
	const [callbackCode] = useState(() =>
		callback ? new URLSearchParams(location.search || currentHash().split("?")[1]).get("code") : null,
	);
	const [callbackInstall] = useState(() => {
		if (!callback) return null;
		const params = new URLSearchParams(
			location.search || currentHash().split("?")[1],
		);
		const installationId = params.get("installation_id");
		const state = params.get("state");
		return installationId && state
			? { installationId: Number(installationId), state }
			: null;
	});
	const [finishing, setFinishing] = useState(callback);
	const errorRef = useRef<HTMLParagraphElement>(null);
	const toast = useToast();
	useEffect(() => {
		const restore = (event: PageTransitionEvent) => {
			if (event.persisted) setBusy(false);
		};
		window.addEventListener("pageshow", restore);
		return () => window.removeEventListener("pageshow", restore);
	}, []);
	useEffect(() => {
		if (error && !busy) errorRef.current?.focus();
	}, [error, busy]);
	useEffect(() => {
		if (!callback) return;
		let live = true;
		const promise = callbackInstall
			? registry.githubInstallComplete(callbackInstall)
			: callbackCode
				? complete(callbackCode)
				: null;
		if (!promise) {
			setError("GitHub did not return an installation or setup code. Close this dialog and try connecting again.");
			setFinishing(false);
			setBusy(false);
			return;
		}
		promise.then(
			() => {
				if (!live) return;
				setFinishing(false);
				setBusy(false);
				onChange();
				clearCallback();
			},
			(failure) => {
				if (!live) return;
				if (isUnauthorized(failure)) void signOut();
				setError(describe(failure));
				setFinishing(false);
				setBusy(false);
			},
		);
		return () => {
			live = false;
		};
		// The callback is consumed once for this dialog; refresh callbacks may change identity.
		// biome-ignore lint/correctness/useExhaustiveDependencies: callback lifetime, not parent renders
	}, [callbackCode, callbackInstall]);
	const app = connection?.github?.app;
	const installation = connection?.github?.installation;
	useEffect(() => {
		if (!app || installation) return;
		const timer = setTimeout(onChange, 5000);
		return () => clearTimeout(timer);
	}, [app, installation, onChange]);
	const close = () => {
		clearCallback();
		onClose();
	};
	const using =
		projects.state === "ready" ? projects.value.projects.flatMap((p) => (!p.recovered && p.repository ? [p] : [])) : [];
	return (
		<Dialog
			title={finishing ? "Finishing GitHub setup" : app ? "Manage GitHub" : "Connect GitHub"}
			subtitle={
				app
					? "Repository access and the projects that use it."
					: "Connect repositories for deploys and pull request previews."
			}
			busy={busy}
			dirty={!app && Boolean(organization)}
			onClose={close}
			back={!callback && onBack ? { label: "All connections", onSelect: onBack } : undefined}
		>
			{(requestClose) => (
				<div className="integration-modal-body">
					{finishing ? (
						<p role="status">Registering your GitHub App…</p>
					) : app ? (
						<>
							<div className="integration-summary">
								<ProviderIcon kind="github" />
								<div>
									<strong>{installation?.account ?? app.owner}</strong>
									<div className="small muted">{app.slug}</div>
								</div>
								<Pill tone={installation ? "ok" : "warn"}>{installation ? "Connected" : "Setup pending"}</Pill>
							</div>
							{!installation && (
								<p className="small muted">
									Your GitHub App is ready. Choose the repositories Telos can access to finish connecting.
								</p>
							)}
							<div className="github-actions">
								<a className="btn primary" href={`${app.htmlUrl}/installations/new`} target="_blank" rel="noreferrer">
									{installation ? "Manage repository access ↗" : "Choose repositories on GitHub ↗"}
								</a>
								<a className="btn ghost" href={app.htmlUrl} target="_blank" rel="noreferrer">
									View GitHub App ↗
								</a>
								<Button
									size="sm"
									disabled={busy}
									onClick={() => {
										onChange();
										reloadProjects();
									}}
								>
									Refresh status
								</Button>
							</div>
							{installation && <RepositoryAccess installation={installation.id} />}
							<section className="github-detail-section">
								<h3>
									Used by projects <span className="muted">{using.length}</span>
								</h3>
								{using.length ? (
									<ul className="github-application-list">
										{using.map((project) => (
											<li key={project.name}>
												<a href={href.project(project.name, "settings")} onClick={requestClose}>
													{project.name}
												</a>
												<span className="mono small muted">
													{project.repository}
													{project.directory && project.directory !== "." ? ` · ${project.directory}` : ""}
												</span>
											</li>
										))}
									</ul>
								) : (
									<p className="small muted">
										No projects use GitHub yet. Choose a repository in project settings.
									</p>
								)}
							</section>
							<section className="integration-danger">
								{disconnecting ? (
									<div className="integration-disconnect-confirm">
										<h3>Disconnect GitHub?</h3>
										<p className="small">
											Repository deploys and previews will stop
											{using.length ? ` for ${using.map((p) => p.name).join(", ")}` : ""}. Project repository
											settings will be kept.
										</p>
										<p className="small muted">
											The GitHub App stays installed. You can remove it separately on GitHub.
										</p>
										<div className="integration-footer">
											<Button disabled={busy} onClick={() => setDisconnecting(false)}>
												Keep connection
											</Button>
											<Button
												tone="danger"
												disabled={busy}
												onClick={async () => {
													setBusy(true);
													setError(null);
													try {
														await registry.disconnect({ id: "github" });
														onChange();
														toast("GitHub disconnected");
														close();
													} catch (failure) {
														if (isUnauthorized(failure)) void signOut();
														setError(describe(failure));
													} finally {
														setBusy(false);
													}
												}}
											>
												{busy ? "Disconnecting…" : "Confirm disconnect"}
											</Button>
										</div>
									</div>
								) : (
									<Button tone="danger" disabled={busy} onClick={() => setDisconnecting(true)}>
										Disconnect GitHub
									</Button>
								)}
							</section>
						</>
					) : (
						<ManifestForm
							organization={organization}
							onOrganization={setOrganization}
							onSubmit={() => setBusy(true)}
							busy={busy}
						/>
					)}
					{error && (
						<p ref={errorRef} className="notice error" role="alert" tabIndex={-1}>
							{error}
						</p>
					)}
				</div>
			)}
		</Dialog>
	);
}

function ManifestForm({
	organization,
	onOrganization,
	onSubmit,
	busy,
}: {
	readonly organization: string;
	readonly onOrganization: (value: string) => void;
	readonly onSubmit: () => void;
	readonly busy: boolean;
}) {
	const [installInfo] = useLoad(() => registry.githubInstallUrl(), []);
	const [manifest, reload] = useLoad(
		() => registry.githubManifest({ origin: location.origin }),
		[],
	);
	if (
		installInfo.state === "ready" &&
		installInfo.value.mode === "official" &&
		installInfo.value.installUrl
	) {
		return (
			<div className="form">
				<p className="small muted">
					Install the official Telos GitHub App ({installInfo.value.appSlug}) on
					the repositories you want this workspace to deploy and preview.
				</p>
				<div className="integration-footer">
					<a
						className="btn primary"
						href={installInfo.value.installUrl}
						onClick={onSubmit}
					>
						Install Telos GitHub App →
					</a>
				</div>
			</div>
		);
	}
	return (
		<>
			<Show of={manifest} skeleton={2} retry={<Button onClick={reload}>Retry setup</Button>}>
				{({ manifest, state }) => (
					<form
						className="form"
						method="post"
						action={
							organization.trim()
								? `https://github.com/organizations/${encodeURIComponent(organization.trim())}/settings/apps/new?state=${encodeURIComponent(state)}`
								: `https://github.com/settings/apps/new?state=${encodeURIComponent(state)}`
						}
						onSubmit={onSubmit}
					>
						<p className="small muted">
							Create a private GitHub App, then choose the repositories to share with Telos.
						</p>
						<input type="hidden" name="manifest" value={JSON.stringify(manifest)} />
						<Field label="Organization (optional)" help="Leave empty to connect your personal account.">
							<input
								className="input"
								value={organization}
								onChange={(event) => onOrganization(event.target.value)}
								placeholder="my-org"
								pattern="[a-zA-Z0-9][a-zA-Z0-9-]*"
								maxLength={39}
								disabled={busy}
							/>
						</Field>
						<details className="small muted">
							<summary>Permissions</summary>
							<p>
								Read repository code; write pull request comments and checks. Telos receives push and pull
								request events.
							</p>
						</details>
						<div className="integration-footer">
							<Button tone="primary" type="submit" disabled={busy}>
								{busy ? "Opening GitHub…" : "Continue on GitHub →"}
							</Button>
						</div>
					</form>
				)}
			</Show>
		</>
	);
}

function RepositoryAccess({ installation }: { readonly installation: number }) {
	const [access, reload] = useLoad(() => registry.githubRepositories(), [installation]);
	return (
		<section className="github-detail-section">
			<h3>Repository access</h3>
			<Show of={access} retry={<Button size="sm" onClick={reload}>Retry repository access</Button>}>
				{({ repositories }) =>
					repositories.length ? (
						<ul className="github-repository-list">
							{repositories.map((repository) => (
								<li key={repository.fullName} className="mono small">
									{repository.fullName}
								</li>
							))}
						</ul>
					) : (
						<p className="small muted">No repositories are accessible. Update access on GitHub.</p>
					)
				}
			</Show>
		</section>
	);
}
