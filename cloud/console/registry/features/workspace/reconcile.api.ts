import { randomBytes, timingSafeEqual } from "node:crypto";
import { api, ok } from "telos/api";
import { clock } from "telos/clock";
import { WORKER_PASS } from "telos/platform";
import { authorize } from "~registry/access/authorize.ts";
import { consoleSessionKey } from "~registry/access/secrets.ts";
import {
	currentWorkspaceId,
	withWorkspace,
} from "~registry/access/workspace-context.ts";
import { controlStore } from "~registry/ports/control/control.port.ts";
import { compactRuns, refreshRuns } from "../deploys/runs.ts";
import { listProjects, resumeForgetting } from "../projects/projects.ts";
import { reconcileProject } from "../pulls/workflow.ts";
import { refreshResourceJobs } from "../resources/jobs.ts";
import { refreshInspections } from "../resources/requirements.ts";

/**
 * Reconcile the active workspace (`currentWorkspaceId()`).
 * Protected by a per-workspace Postgres lease (`workspace_leases`) so
 * overlapping passes for the same workspace never step on each other, while
 * independent workspaces can reconcile in parallel.
 */
export async function reconcileWorkspace() {
	const workspaceId = currentWorkspaceId();
	const began = clock.timestamp();
	const startBy = began + WORKER_PASS.startBySeconds * 1000;
	const owner = randomBytes(16).toString("hex");
	const until = began + WORKER_PASS.leaseSeconds * 1000;

	const acquired = await controlStore.acquireWorkspaceLease(
		workspaceId,
		owner,
		until,
		began,
	);
	if (!acquired) return { busy: true, problems: [] as string[] };

	const problems: string[] = [];
	try {
		await refreshInspections();
		await refreshRuns(startBy);
		try {
			problems.push(...(await resumeForgetting()));
		} catch (error) {
			problems.push((error as Error).message);
		}
		for (const found of await listProjects()) {
			if (!found.recovered && found.lifecycle.state === "forgetting") continue;
			try {
				for (const problem of await reconcileProject(found))
					problems.push(`${found.name}: ${problem}`);
			} catch (error) {
				problems.push(`${found.name}: ${(error as Error).message}`);
			}
		}
		await refreshInspections();
		const runs = await refreshRuns(startBy);
		await refreshResourceJobs(
			new Set(
				runs
					.filter((run) => run.status === "running")
					.map((run) => run.request.project),
			),
			startBy,
		);
		await compactRuns();
		return { busy: false, problems };
	} finally {
		await controlStore.releaseWorkspaceLease(workspaceId, owner);
	}
}

/** Reconcile the authenticated caller's active workspace on demand. */
export const syncWorkspace = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/workspace/sync",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async () => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		return ok(await reconcileWorkspace());
	},
);

/**
 * Scheduled EventBridge sweep across all active workspaces.
 * Each workspace reconciles in its own isolated `withWorkspace` scope and
 * per-workspace Postgres lease.
 */
export const scheduledSync = api(
	{ mode: "raw", expose: true, method: "POST", path: "/internal/reconcile" },
	async (request) => {
		const actual = Buffer.from(
			request.headers.get("x-telos-schedule-key") ?? "",
		);
		const expected = Buffer.from(consoleSessionKey());
		if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
			return Response.json(
				{ error: { code: "unauthorized" } },
				{ status: 401 },
			);
		const workspaceIds = await controlStore.listWorkspacesToReconcile();
		if (workspaceIds.length === 0) {
			return Response.json(await reconcileWorkspace());
		}
		const results: Record<
			string,
			{ readonly busy: boolean; readonly problems: readonly string[] }
		> = {};
		for (const workspaceId of workspaceIds) {
			results[workspaceId] = await withWorkspace(workspaceId, () =>
				reconcileWorkspace(),
			);
		}
		return Response.json({ workspaces: results });
	},
);
