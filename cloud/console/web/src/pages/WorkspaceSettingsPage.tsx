import { useState } from "react";
import { registry } from "~telos/browser";
import { href, navigateHash } from "../router.ts";
import {
	describe,
	getActiveWorkspace,
	type SessionInfo,
} from "../session.ts";
import { Button, Field, Page, Pill, Show, useLoad, useToast } from "../ui.tsx";

export function WorkspaceSettingsPage({
	session,
	onWorkspacesChanged,
}: {
	readonly session: SessionInfo;
	readonly onWorkspacesChanged: () => Promise<void>;
}) {
	const [infra, reloadInfra] = useLoad(
		() => registry.getWorkspaceSettings(),
		[],
	);
	const [team, reloadTeam] = useLoad(() => registry.listWorkspaceMembers(), []);
	const [conns] = useLoad(() => registry.listWorkspaceConnections(), []);
	const [inviteEmail, setInviteEmail] = useState("");
	const [inviteRole, setInviteRole] = useState<"member" | "admin">("member");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const toast = useToast();

	const active = session.activeWorkspace;
	const isAdmin = active?.role === "admin" || active?.role === "owner";
	const isOwner = active?.role === "owner";

	const awsConnections =
		conns.state === "ready"
			? conns.value.connections.filter(
					(c) => c.provider === "aws" && c.status === "verified",
				)
			: [];

	const saveInfra = async (patch: {
		stateBackend?: "telos_managed" | "aws_s3";
		awsHostConnectionId?: string | null;
	}) => {
		setBusy(true);
		setError(null);
		try {
			await registry.updateWorkspaceSettings(patch);
			reloadInfra();
			toast("Workspace settings updated");
		} catch (failure) {
			setError(describe(failure));
		} finally {
			setBusy(false);
		}
	};

	const sendInvite = async (event: React.FormEvent) => {
		event.preventDefault();
		if (!inviteEmail.trim()) return;
		setBusy(true);
		setError(null);
		try {
			const res = await registry.inviteWorkspaceMember({
				email: inviteEmail.trim(),
				role: inviteRole,
			});
			setInviteEmail("");
			reloadTeam();
			const url = `${location.origin}/${href.invite(res.invitation.id)}`;
			await navigator.clipboard?.writeText(url).catch(() => undefined);
			toast("Invitation created (link copied to clipboard)");
		} catch (failure) {
			setError(describe(failure));
		} finally {
			setBusy(false);
		}
	};

	const exportState = async () => {
		const ws = getActiveWorkspace();
		const res = await fetch("/api/workspace/state/export", {
			headers: ws ? { "x-telos-workspace": ws } : {},
		});
		if (!res.ok) {
			setError(`Export failed (${res.status})`);
			return;
		}
		const blob = await res.blob();
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = `telos-workspace-${active?.slug ?? "export"}.json`;
		a.click();
		URL.revokeObjectURL(url);
	};

	return (
		<Page
			title="Workspace settings"
			crumbs={[{ label: active?.name ?? "Workspace" }]}
			sub="State backend, runner host, and team members."
		>
			{error && (
				<p className="notice error" style={{ marginBottom: "1rem" }}>
					{error}
				</p>
			)}

			<div style={{ display: "grid", gap: "1.5rem", maxWidth: "48rem" }}>
				<section className="card">
					<div className="card-body">
						<h2>Pulumi State &amp; Runner Host</h2>
						<p className="small muted">
							Your applications, databases, and build runners always live in your
							own cloud accounts. Choose where encrypted Pulumi state files are
							stored.
						</p>
						<Show of={infra}>
							{({ settings }) => (
								<div className="form" style={{ marginTop: "1rem" }}>
									<Field label="State backend">
										<select
											className="input"
											disabled={!isAdmin || busy}
											value={settings.stateBackend}
											onChange={(e) =>
												void saveInfra({
													stateBackend: e.target.value as
														| "telos_managed"
														| "aws_s3",
												})
											}
										>
											<option value="telos_managed">
												Telos-Managed State (isolated encrypted S3 + 1-click export)
											</option>
											<option
												value="aws_s3"
												disabled={!settings.awsHostConnectionId}
											>
												Bring Your Own AWS S3 + KMS (uses Workspace AWS host)
											</option>
										</select>
									</Field>

									<Field
										label="Workspace AWS Host (CodeBuild runners &amp; optional BYO S3 state)"
										help="Connect an AWS account in Connections with Workspace Host enabled to select it here."
									>
										<select
											className="input"
											disabled={!isAdmin || busy}
											value={settings.awsHostConnectionId ?? ""}
											onChange={(e) =>
												void saveInfra({
													awsHostConnectionId: e.target.value || null,
												})
											}
										>
											<option value="">None selected</option>
											{awsConnections.map((conn) => (
												<option key={conn.id} value={conn.id}>
													{conn.label ?? conn.name ?? conn.id} (
													{conn.aws?.accountId} · {conn.aws?.region})
												</option>
											))}
										</select>
									</Field>

									{isAdmin && (
										<div style={{ marginTop: "0.5rem" }}>
											<Button
												size="sm"
												disabled={busy}
												onClick={() => void exportState()}
											>
												Export workspace state archive (.json)
											</Button>
										</div>
									)}
								</div>
							)}
						</Show>
					</div>
				</section>

				<section className="card">
					<div className="card-body">
						<h2>Members &amp; Invitations</h2>
						<Show of={team}>
							{({ members, invitations }) => (
								<>
									<ul className="github-application-list">
										{members.map((m) => (
											<li
												key={m.id}
												style={{
													display: "flex",
													justifyContent: "space-between",
													alignItems: "center",
													gap: "0.75rem",
												}}
											>
												<div>
													<strong>{m.name}</strong>{" "}
													<span className="small muted">{m.email}</span>
												</div>
												<div
													style={{
														display: "flex",
														alignItems: "center",
														gap: "0.5rem",
													}}
												>
													<Pill>{m.role}</Pill>
													{isAdmin && m.userId !== session.user.id && (
														<Button
															size="sm"
															tone="danger"
															disabled={busy}
															onClick={async () => {
																setBusy(true);
																try {
																	await registry.removeWorkspaceMember({
																		id: m.id,
																	});
																	reloadTeam();
																	toast(`Removed ${m.email}`);
																} catch (failure) {
																	setError(describe(failure));
																} finally {
																	setBusy(false);
																}
															}}
														>
															Remove
														</Button>
													)}
												</div>
											</li>
										))}
									</ul>

									{invitations.length > 0 && (
										<div style={{ marginTop: "1rem" }}>
											<h3 className="small muted">Pending invitations</h3>
											<ul className="github-application-list">
												{invitations.map((inv) => (
													<li
														key={inv.id}
														style={{
															display: "flex",
															justifyContent: "space-between",
															alignItems: "center",
															gap: "0.75rem",
														}}
													>
														<span>
															{inv.email} <Pill>{inv.role}</Pill>
														</span>
														<div style={{ display: "flex", gap: "0.5rem" }}>
															<Button
																size="sm"
																onClick={() => {
																	const url = `${location.origin}/${href.invite(inv.id)}`;
																	void navigator.clipboard?.writeText(url);
																	toast("Invite link copied");
																}}
															>
																Copy link
															</Button>
															{isAdmin && (
																<Button
																	size="sm"
																	tone="danger"
																	disabled={busy}
																	onClick={async () => {
																		setBusy(true);
																		try {
																			await registry.revokeWorkspaceInvitation({
																				id: inv.id,
																			});
																			reloadTeam();
																		} catch (failure) {
																			setError(describe(failure));
																		} finally {
																			setBusy(false);
																		}
																	}}
																>
																	Revoke
																</Button>
															)}
														</div>
													</li>
												))}
											</ul>
										</div>
									)}

									{isAdmin && (
										<form
											className="form"
											style={{ marginTop: "1rem" }}
											onSubmit={(e) => void sendInvite(e)}
										>
											<div style={{ display: "flex", gap: "0.5rem" }}>
												<input
													className="input"
													type="email"
													required
													placeholder="teammate@company.com"
													value={inviteEmail}
													onChange={(e) => setInviteEmail(e.target.value)}
													disabled={busy}
												/>
												<select
													className="input"
													style={{ width: "auto" }}
													value={inviteRole}
													onChange={(e) =>
														setInviteRole(e.target.value as "member" | "admin")
													}
													disabled={busy}
												>
													<option value="member">Member</option>
													<option value="admin">Admin</option>
												</select>
												<Button tone="primary" type="submit" disabled={busy}>
													Invite
												</Button>
											</div>
										</form>
									)}
								</>
							)}
						</Show>
					</div>
				</section>

				{isOwner && session.workspaces.length > 1 && (
					<section className="card">
						<div className="card-body">
							<h2>Danger zone</h2>
							<p className="small muted">
								Delete this workspace and remove all control-plane metadata.
								Resources already deployed in your cloud accounts are not
								destroyed.
							</p>
							<Button
								tone="danger"
								disabled={busy}
								onClick={async () => {
									if (
										!confirm(
											`Delete workspace "${active?.name}"? This cannot be undone.`,
										)
									)
										return;
									setBusy(true);
									try {
										await registry.deleteWorkspace();
										await onWorkspacesChanged();
										navigateHash(href.projects());
										toast("Workspace deleted");
									} catch (failure) {
										setError(describe(failure));
									} finally {
										setBusy(false);
									}
								}}
							>
								Delete workspace
							</Button>
						</div>
					</section>
				)}
			</div>
		</Page>
	);
}
