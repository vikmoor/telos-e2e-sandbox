import { Link } from "@tanstack/react-router";
import * as Popover from "@radix-ui/react-popover";
import { type ReactNode, useEffect, useState } from "react";
import { registry } from "~telos/browser";
import { href, navigateHash, type Route } from "../router.ts";
import { describe, type SessionInfo, signOut } from "../session.ts";
import { Button, ErrorNotice, Field, useToast } from "../ui.tsx";
import { ProjectScope } from "./ProjectScope.tsx";
import "./console-header.css";

const projectDestinations = [
	["environments", "Environments", "▤"],
	["pulls", "Pull requests", "⑂"],
	["settings", "Project settings", "⚙︎"],
] as const;

function WorkspaceSwitcher({
	session,
	onSelectWorkspace,
	children,
}: {
	readonly session: SessionInfo;
	readonly onSelectWorkspace: (slug: string) => Promise<void>;
	readonly children?: (switcher: ReactNode) => ReactNode;
}) {
	const [creating, setCreating] = useState(false);
	const [name, setName] = useState("");
	const [slug, setSlug] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const toast = useToast();

	const create = async (event: React.FormEvent) => {
		event.preventDefault();
		setBusy(true);
		setError(null);
		try {
			const derivedSlug =
				slug.trim() ||
				name
					.trim()
					.toLowerCase()
					.replace(/[^a-z0-9]+/gu, "-")
					.replace(/^-+|-+$/gu, "");
			const res = await registry.createWorkspace({
				name: name.trim(),
				slug: derivedSlug,
			});
			setCreating(false);
			setName("");
			setSlug("");
			await onSelectWorkspace(res.workspace.slug);
			toast(`Created workspace ${res.workspace.name}`);
			navigateHash(href.projects());
		} catch (failure) {
			setError(describe(failure));
		} finally {
			setBusy(false);
		}
	};

	const switcher = (
		<div style={{ display: "grid", gap: "0.4rem", marginBottom: "0.5rem" }}>
			<div style={{ display: "flex", gap: "0.35rem", alignItems: "center" }}>
				<select
					aria-label="Active workspace"
					className="input"
					style={{ padding: "0.25rem 0.4rem", fontSize: "0.85rem" }}
					value={session.activeWorkspace?.slug ?? ""}
					onChange={(e) => {
						const next = e.target.value;
						if (next) void onSelectWorkspace(next);
					}}
				>
					{session.workspaces.map((ws) => (
						<option key={ws.id} value={ws.slug}>
							{ws.name}
						</option>
					))}
				</select>
				<button
					type="button"
					className="btn sm ghost"
					aria-label="Create workspace"
					aria-expanded={creating}
					title="Create workspace"
					onClick={() => setCreating((open) => !open)}
				>
					+
				</button>
			</div>
			{creating && (
				<form
					className="form"
					style={{
						padding: "0.5rem",
						border: "1px solid var(--border)",
						borderRadius: "6px",
					}}
					onSubmit={(e) => void create(e)}
				>
					<Field label="Workspace name">
						<input
							className="input"
							required
							placeholder="Acme Corp"
							value={name}
							onChange={(e) => setName(e.target.value)}
							disabled={busy}
						/>
					</Field>
					<Field label="Slug (optional)">
						<input
							className="input mono"
							placeholder="acme"
							pattern="[a-z0-9-]+"
							value={slug}
							onChange={(e) => setSlug(e.target.value)}
							disabled={busy}
						/>
					</Field>
					{error && <ErrorNotice className="small">{error}</ErrorNotice>}
					<div style={{ display: "flex", gap: "0.4rem" }}>
						<Button size="sm" tone="primary" type="submit" disabled={busy}>
							{busy ? "Creating…" : "Create"}
						</Button>
						<Button
							size="sm"
							type="button"
							disabled={busy}
							onClick={() => setCreating(false)}
						>
							Cancel
						</Button>
					</div>
				</form>
			)}
		</div>
	);
	// The draft stays here even when the popover unmounts its content.
	return children ? children(switcher) : switcher;
}

export function WorkspaceSidebar({
	route,
	session,
	onSelectWorkspace,
}: {
	readonly route: Route;
	readonly session: SessionInfo;
	readonly onSelectWorkspace: (slug: string) => Promise<void>;
}) {
	const onProjects = route.page === "home" || route.page === "projects";
	const onConnections =
		route.page === "connections" || route.page === "github-callback";
	const onSettings = route.page === "workspace-settings";
	return (
		<aside className="workspace-sidebar">
			<Link className="brand" to="/projects" activeOptions={{ exact: true }}>
				<span className="logo" aria-hidden="true" />
				Telos
			</Link>
			<WorkspaceSwitcher
				session={session}
				onSelectWorkspace={onSelectWorkspace}
			/>
			<nav className="nav" aria-label="Workspace">
				<a
					href={href.projects()}
					aria-current={onProjects ? "page" : undefined}
				>
					Projects
				</a>
				<a
					href={href.connections()}
					aria-current={onConnections ? "page" : undefined}
				>
					Connections
				</a>
				<a
					href={href.workspaceSettings()}
					aria-current={onSettings ? "page" : undefined}
				>
					Settings
				</a>
			</nav>
			<div className="console-account">
				<span title={session.identity}>{session.user.name || session.identity}</span>
				<button
					type="button"
					className="btn sm ghost"
					onClick={() => void signOut()}
				>
					Sign out
				</button>
			</div>
		</aside>
	);
}

export function ConsoleRail({ route }: { readonly route: Route }) {
	if (!("project" in route)) return null;
	const tab = route.page === "project" ? route.tab : undefined;
	const section =
		route.page === "pull"
			? "pulls"
			: tab === "pulls" || tab === "settings"
				? tab
				: "environments";
	return (
		<div className="console-rail">
			<nav aria-label="Project">
				{projectDestinations.map(([destination, label, icon]) => (
					<Link
						key={destination}
						to="/projects/$project/{-$tab}"
						params={{
							project: route.project,
							...(destination === "environments" ? {} : { tab: destination }),
						}}
						activeOptions={{ exact: true }}
						aria-label={label}
						aria-current={
							section === destination
								? tab === destination
									? "page"
									: "location"
								: undefined
						}
					>
						<span className="console-rail-icon" aria-hidden="true">
							{icon}
						</span>
						<span className="console-rail-label" aria-hidden="true">
							{label}
						</span>
					</Link>
				))}
			</nav>
		</div>
	);
}

function WorkspacePopover({
	route,
	session,
	onSelectWorkspace,
	children,
}: {
	readonly route: Route;
	readonly session: SessionInfo;
	readonly onSelectWorkspace: (slug: string) => Promise<void>;
	readonly children: ReactNode;
}) {
	const [open, setOpen] = useState(false);
	useEffect(() => {
		setOpen(false);
	}, [route]);

	return (
		<WorkspaceSwitcher session={session} onSelectWorkspace={onSelectWorkspace}>
			{(switcher) => (
				<Popover.Root open={open} onOpenChange={setOpen}>
					<div className="console-workspace">
						<Popover.Trigger className="console-workspace-trigger">
							{session.activeWorkspace?.name ?? "Workspace"}
						</Popover.Trigger>
						<Popover.Content
							align="end"
							sideOffset={7}
							collisionPadding={8}
							className="console-workspace-panel"
							aria-label="Workspace and account"
							onClick={(event) => {
								if (event.target instanceof Element && event.target.closest("a")) {
									setOpen(false);
								}
							}}
						>
							{switcher}
							{children}
						</Popover.Content>
					</div>
				</Popover.Root>
			)}
		</WorkspaceSwitcher>
	);
}

export function ConsoleHeader({
	route,
	session,
	onSelectWorkspace,
}: {
	readonly route: Route;
	readonly session: SessionInfo;
	readonly onSelectWorkspace: (slug: string) => Promise<void>;
}) {
	const inConnections =
		route.page === "connections" || route.page === "github-callback";
	const who = session.user.name || session.identity;
	return (
		<header className="console-header">
			<Link className="brand" to="/projects" activeOptions={{ exact: true }}>
				<span className="logo" aria-hidden="true" />
				Telos
			</Link>
			{"project" in route && <ProjectScope route={route} />}
			<WorkspacePopover route={route} session={session} onSelectWorkspace={onSelectWorkspace}>
				<nav className="nav" aria-label="Workspace">
					<a
						href={href.projects()}
						aria-current={
							route.page === "projects" || route.page === "home"
								? "page"
								: undefined
						}
					>
						All projects
					</a>
					<a
						href={href.newProject()}
						aria-current={route.page === "new-project" ? "page" : undefined}
					>
						Create project
					</a>
					<a
						href={href.connections()}
						aria-current={
							inConnections
								? route.page === "connections" &&
									route.section === "connections"
									? "page"
									: "location"
								: undefined
						}
					>
						Connections
					</a>
					<a
						href={href.workspaceSettings()}
						aria-current={
							route.page === "workspace-settings" ? "page" : undefined
						}
					>
						Settings
					</a>
				</nav>
				<div className="console-account">
					<span title={session.identity}>{who}</span>
					<button
						type="button"
						className="btn sm ghost"
						onClick={() => void signOut()}
					>
						Sign out
					</button>
				</div>
			</WorkspacePopover>
		</header>
	);
}
