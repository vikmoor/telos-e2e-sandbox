import { QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useState } from "react";
import {
	getActiveWorkspace,
	isUnauthorized,
	type SessionInfo,
	signOut,
	type WorkspaceInfo,
} from "./session.ts";

const Workspace = createContext<WorkspaceInfo | null>(null);

export function useQueryWorkspace(): WorkspaceInfo | null {
	return useContext(Workspace);
}

export function ConsoleQueries({
	session,
	children,
}: {
	readonly session: SessionInfo;
	readonly children: ReactNode;
}) {
	const workspace = session.activeWorkspace;
	return (
		<WorkspaceQueries
			key={JSON.stringify([session.user.id, workspace?.id, workspace?.slug])}
			workspace={workspace}
		>
			{children}
		</WorkspaceQueries>
	);
}

function WorkspaceQueries({
	workspace,
	children,
}: {
	readonly workspace: WorkspaceInfo | null;
	readonly children: ReactNode;
}) {
	const [client] = useState(() => {
		let signingOut = false;
		return new QueryClient({
			queryCache: new QueryCache({
				onError(error, query) {
					if (
						signingOut ||
						!isUnauthorized(error) ||
						query.getObserversCount() === 0 ||
						getActiveWorkspace() !== (workspace?.slug ?? null)
					) return;
					signingOut = true;
					void signOut().catch(() => {
						signingOut = false;
					});
				},
			}),
			defaultOptions: {
				queries: {
					retry: false,
					refetchOnWindowFocus: false,
					refetchOnReconnect: false,
				},
			},
		});
	});
	return (
		<QueryClientProvider client={client}>
			<Workspace.Provider value={workspace}>{children}</Workspace.Provider>
		</QueryClientProvider>
	);
}
