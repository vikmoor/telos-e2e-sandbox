import { useCallback, useEffect, useState } from "react";
import { ConnectionsPage } from "./pages/ConnectionsPage.tsx";
import {
	ConsoleHeader,
	ConsoleRail,
	WorkspaceSidebar,
} from "./pages/ConsoleHeader.tsx";
import { DeviceAuthPage } from "./pages/DeviceAuthPage.tsx";
import { EnvironmentPage } from "./pages/EnvironmentPage.tsx";
import { InvitePage } from "./pages/InvitePage.tsx";
import { NewProjectPage } from "./pages/NewProjectPage.tsx";
import { PreviewPage } from "./pages/PreviewPage.tsx";
import { ProjectPage } from "./pages/ProjectPage.tsx";
import { OpenProject, ProjectsPage } from "./pages/ProjectsPage.tsx";
import { PullRequestPage } from "./pages/PullRequests.tsx";
import { SignIn } from "./pages/SignIn.tsx";
import { WorkspaceSettingsPage } from "./pages/WorkspaceSettingsPage.tsx";
import { ConsoleQueries } from "./queries.tsx";
import { currentHash, installHashLinks } from "./router.ts";
import { type Route, workspaceSlugFromHash } from "./routes.ts";
import {
	currentSession,
	type SessionInfo,
	setActiveWorkspace,
} from "./session.ts";
import { ToastProvider } from "./ui.tsx";

function Routed({
	route,
	session,
	onSelectWorkspace,
	onWorkspacesChanged,
}: {
	readonly route: Route;
	readonly session: SessionInfo;
	readonly onSelectWorkspace: (slug: string) => Promise<void>;
	readonly onWorkspacesChanged: () => Promise<void>;
}) {
	switch (route.page) {
		case "invite":
			return <InvitePage id={route.id} onAccepted={onSelectWorkspace} />;
		case "device":
			return <DeviceAuthPage initialCode={route.userCode ?? ""} />;
		case "workspace-settings":
			return (
				<WorkspaceSettingsPage
					session={session}
					onWorkspacesChanged={onWorkspacesChanged}
				/>
			);
		case "pull":
			return (
				<PullRequestPage
					key={`${route.project}:${route.number}`}
					project={route.project}
					number={route.number}
				/>
			);
		case "project":
			return route.tab === "open" ? (
				<OpenProject key={route.project} project={route.project} />
			) : (
				<ProjectPage
					key={route.project}
					project={route.project}
					tab={route.tab}
				/>
			);
		case "environment":
			return (
				<EnvironmentPage
					key={`${route.project}:${route.environment}`}
					project={route.project}
					environment={route.environment}
					tab={route.tab}
					attemptId={route.attemptId}
				/>
			);
		case "preview":
			return (
				<PreviewPage
					key={`${route.project}:${route.preview}`}
					project={route.project}
					environment={route.environment}
					preview={route.preview}
					tab={route.tab}
				/>
			);
		case "new-project":
			return <NewProjectPage />;
		case "connections":
			return <ConnectionsPage openGitHub={route.section === "git"} />;
		case "github-callback":
			return <ConnectionsPage callback />;
		case "home":
		case "projects":
			return <ProjectsPage />;
	}
}

export function App({ route }: { readonly route: Route }) {
	const [session, setSession] = useState<SessionInfo | null | undefined>(
		undefined,
	);
	const [error, setError] = useState<string | null>(null);

	const refreshSession = useCallback(async (slug?: string) => {
		if (slug) setActiveWorkspace(slug);
		try {
			const next = await currentSession();
			setSession(next);
			setError(null);
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : String(failure));
			setSession(null);
		}
	}, []);

	useEffect(() => {
		const removeHashLinks = installHashLinks();
		const hashSlug = workspaceSlugFromHash(currentHash());
		if (hashSlug) setActiveWorkspace(hashSlug);
		void refreshSession();
		const onSignedOut = () => setSession(null);
		window.addEventListener("telos:signed-out", onSignedOut);
		return () => {
			removeHashLinks();
			window.removeEventListener("telos:signed-out", onSignedOut);
		};
	}, [refreshSession]);

	if (session === undefined) return null;
	if (!session)
		return (
			<SignIn
				error={error}
				onAuthenticated={(next) => {
					setSession(next);
					setError(null);
				}}
			/>
		);

	const workspaceKey = session.activeWorkspace?.id ?? "none";

	return (
		<ToastProvider>
			<ConsoleQueries session={session}>
			<div className="shell">
				{"project" in route ? (
					<>
						<ConsoleHeader
							route={route}
							session={session}
							onSelectWorkspace={refreshSession}
						/>
						<div className="console-body">
							<ConsoleRail route={route} />
							<main className="content" key={workspaceKey}>
								<Routed
									route={route}
									session={session}
									onSelectWorkspace={refreshSession}
									onWorkspacesChanged={() => refreshSession()}
								/>
							</main>
						</div>
					</>
				) : (
					<div className="workspace-shell">
						<WorkspaceSidebar
							route={route}
							session={session}
							onSelectWorkspace={refreshSession}
						/>
						<main className="content" key={workspaceKey}>
							<Routed
								route={route}
								session={session}
								onSelectWorkspace={refreshSession}
								onWorkspacesChanged={() => refreshSession()}
							/>
						</main>
					</div>
				)}
			</div>
			</ConsoleQueries>
		</ToastProvider>
	);
}
