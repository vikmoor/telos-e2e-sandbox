import { queryOptions, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { registry } from "~telos/browser";
import { useQueryWorkspace } from "../queries.tsx";
import type { WorkspaceInfo } from "../session.ts";

export function deployProjectKey(
	workspace: WorkspaceInfo | null,
	project: string,
) {
	return ["deploys", workspace?.id ?? null, project] as const;
}

/** Refresh the deployment lists mounted for this project after a user action. */
export function useReloadDeploys(project: string) {
	const workspace = useQueryWorkspace();
	const client = useQueryClient();
	return useCallback(() => {
		void client.invalidateQueries({
			queryKey: deployProjectKey(workspace, project),
		});
	}, [client, project, workspace]);
}

export function deploymentRequest(
	workspace: WorkspaceInfo | null,
	signal: AbortSignal,
) {
	return { signal, headers: { "x-telos-workspace": workspace?.slug ?? "" } };
}

export function deployListOptions(
	workspace: WorkspaceInfo | null,
	project: string,
	environment?: string,
) {
	return queryOptions({
		queryKey: [
			...deployProjectKey(workspace, project),
			environment ?? null,
		] as const,
		queryFn: ({ signal }) =>
			registry.listDeploys(
				{ project, ...(environment ? { environment } : {}) },
				deploymentRequest(workspace, signal),
			),
	});
}
