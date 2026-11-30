import { queryOptions, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BrowserRequestOptions } from "telos/browser";
import { registry } from "~telos/browser";
import { useLive } from "../live.ts";
import { useQueryWorkspace } from "../queries.tsx";
import { messageOf, type WorkspaceInfo } from "../session.ts";
import type { Loaded } from "../ui.tsx";
import { withActivity } from "./canvas/deployWords.ts";
import { type Deploy, latestAttempt, viewDeploy } from "./Deploys.tsx";
import {
	deploymentRequest,
	deployProjectKey,
	useReloadDeploys,
} from "./deploymentQueries.ts";

/** What `deployActivity` says of one attempt: its phase, status, and latest log. */
export type Activity = Awaited<ReturnType<typeof registry.deployActivity>>;

export type DeployReading = {
	readonly deploys: readonly Deploy[];
	/**
	 * The latest attempt's activity, read in the same look as the list while it is on its way (and
	 * once more as it ends, for its last log): its phase and status are never older than the list's.
	 */
	readonly activity: { readonly id: string; readonly value: Activity } | null;
};

/** How often an environment's deploys are read while one is queued or running, and otherwise. */
export const BUSY_MS = 2000;
export const IDLE_MS = 5000;

const onItsWay = (status: string | undefined) =>
	status === "queued" || status === "running";

async function readDeploys(
	project: string,
	environment: string,
	request: BrowserRequestOptions,
	previous: DeployReading["activity"],
): Promise<DeployReading> {
	const listed = await registry.listDeploys({ project, environment }, request);
	const latest = latestAttempt(listed.deploys.map(viewDeploy), environment);
	let activity = latest && previous?.id === latest.id ? previous : null;
	// Read activity once more as this attempt ends, so the last phase and log stay available.
	if (latest && (onItsWay(latest.status) || onItsWay(activity?.value.status))) {
		try {
			activity = {
				id: latest.id,
				value: await registry.deployActivity(
					{ project, id: latest.id },
					request,
				),
			};
		} catch {
			request.signal?.throwIfAborted();
			// The list can still advance when the activity read fails.
		}
	}
	return {
		deploys: withActivity(
			listed,
			latest?.id,
			activity?.value ?? null,
		).deploys.map(viewDeploy),
		activity,
	};
}

export function environmentDeployOptions(
	workspace: WorkspaceInfo | null,
	project: string,
	environment: string,
) {
	const queryKey = [
		...deployProjectKey(workspace, project),
		environment,
		"reading",
	] as const;
	return queryOptions({
		queryKey,
		queryFn: ({ client, signal }) =>
			readDeploys(
				project,
				environment,
				deploymentRequest(workspace, signal),
				client.getQueryData<DeployReading>(queryKey)?.activity ?? null,
			),
	});
}

/**
 * The one owner of an environment's deploy state on its page: header, corner, cards, bar and the
 * Deploy tab all read this one reading, so they never disagree. While any deploy of the
 * environment is queued or running, or one asked for here is not listed yet, it is read every
 * `BUSY_MS`, whatever the reading says (a deploy that stays queued is read again all the same);
 * otherwise every `IDLE_MS` while `idle` asks for it (a deploy started elsewhere arrives), and
 * never while the tab is hidden (`useLive`). `onEnded` hears of each deploy seen on its way that
 * has since ended, once, saying whether it was asked for here.
 */
export function useEnvironmentDeploys(
	project: string,
	environment: string,
	{
		idle,
		onEnded,
	}: {
		readonly idle: boolean;
		readonly onEnded?: (deploy: Deploy, askedHere: boolean) => void;
	},
) {
	const workspace = useQueryWorkspace();
	const reload = useReloadDeploys(project);
	const { data, error, refetch } = useQuery(
		environmentDeployOptions(workspace, project, environment),
	);
	// Deploys asked for here (by id) until they end; the one not listed yet keeps the reading fast.
	const mine = useRef(new Set<string>());
	const [awaiting, setAwaiting] = useState<string | null>(null);
	const last = useRef<DeployReading | null>(null);
	const ended = useRef(onEnded);
	ended.current = onEnded;

	// biome-ignore lint/correctness/useExhaustiveDependencies: locally started attempts belong to this workspace and route
	useEffect(() => {
		mine.current = new Set();
		setAwaiting(null);
		last.current = null;
	}, [workspace?.id, project, environment]);

	useEffect(() => {
		const previous = last.current;
		if (!data || (previous === data && awaiting === null)) return;
		last.current = data;
		const movingBefore = new Set(
			previous?.deploys
				.filter((deploy) => onItsWay(deploy.status))
				.map((deploy) => deploy.id),
		);
		for (const deploy of data.deploys) {
			if (onItsWay(deploy.status)) continue;
			const startedHere = mine.current.delete(deploy.id);
			if (startedHere || movingBefore.has(deploy.id))
				ended.current?.(deploy, startedHere);
		}
		setAwaiting((id) =>
			id && data.deploys.some((deploy) => deploy.id === id) ? null : id,
		);
	}, [awaiting, data]);

	const busy =
		awaiting !== null ||
		data?.deploys.some((deploy) => onItsWay(deploy.status));
	useLive(() => void refetch({ cancelRefetch: false }), {
		every: busy ? BUSY_MS : IDLE_MS,
		enabled: !!busy || idle,
	});

	const initialError = data === undefined ? error : null;
	const deploys = useMemo<
		Loaded<{ readonly deploys: readonly Deploy[] }>
	>(() => {
		if (data) return { state: "ready", value: data };
		if (initialError)
			return { state: "error", message: messageOf(initialError) };
		return { state: "loading" };
	}, [data, initialError]);
	return {
		deploys,
		activity: data?.activity ?? null,
		/** A deploy asked for here and not listed yet. */
		awaiting,
		/** Read again now. */
		reload,
		/** A deploy was asked for here: followed closely until it ends, which `onEnded` says was asked here. */
		started: useCallback(
			(id: string) => {
				mine.current.add(id);
				setAwaiting(id);
				reload();
			},
			[reload],
		),
	};
}
