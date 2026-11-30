import { api, fail, ok } from "telos/api";
import { accessProblem, pullRequestPreviewName } from "telos/platform";
import { authorize } from "~registry/access/authorize.ts";
import { diffProvisionedResources } from "~registry/domain/diff.ts";
import { github } from "~registry/ports/github/github.port.ts";
import { isLocalDemoMode } from "~registry/ports/host/demo.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import { readDocument } from "../config/documents.ts";
import { githubStore } from "../connections/store.ts";
import { appToken, checkName, listRuns, presentRun } from "../deploys/runs.ts";
import {
	previewMadeFrom,
	previewSource,
	projectSource,
} from "../deploys/sources.ts";
import { project, projectsOn } from "../projects/projects.ts";
import { previewProblems } from "./removal.ts";
import {
	approvalHolds,
	approve,
	readApproval,
	reviewContext,
} from "./reviews.ts";
import { queuePull } from "./workflow.ts";

export const listPullRequests = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects/:project/pulls",
		errors: { unauthorized: 401, forbidden: 403, unavailable: 422 },
	},
	async (input: { readonly project: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const found = await project(input.project);
		const token = await appToken();
		if (!found?.repository || !token)
			return fail(
				"unavailable",
				"Connect the project's GitHub repository first.",
			);
		return ok({ pulls: await github.pullRequests(token, found.repository) });
	},
);
export const getPullRequest = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects/:project/pulls/:number",
		errors: { unauthorized: 401, forbidden: 403, unavailable: 422 },
	},
	async (input: { readonly project: string; readonly number: number }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		try {
			const context = await reviewContext(input.project, input.number);
			const base = context.from
				? await hostPort.records.getReceipt(input.project, context.from)
				: undefined;
			const before = base
				? await hostPort.records.getCatalog(
						input.project,
						base.catalogFingerprint,
					)
				: undefined;
			const current =
				context.run?.id === context.current?.runId
					? context.current
					: undefined;
			// Keep architecture & storyboard review visible even if a later redeploy is queued/failed.
			const reviewReceipt =
				current ??
				(context.current?.commit === context.pull.sha
					? context.current
					: undefined);
			const after = reviewReceipt
				? await hostPort.records.getCatalog(
						input.project,
						reviewReceipt.catalogFingerprint,
					)
				: undefined;
			const record = await hostPort.records.getPreview(
				input.project,
				pullRequestPreviewName(input.number),
			);
			const saved = await readApproval(input.project, input.number);
			const deploys = projectSource(context.found);
			const madeFromCurrentSource =
				!!record &&
				!!deploys &&
				previewMadeFrom(previewSource(record), deploys);
			const approved = approvalHolds(saved, context);
			let changedFiles: readonly {
				readonly filename: string;
				readonly status: "added" | "modified" | "removed" | "renamed";
				readonly additions: number;
				readonly deletions: number;
			}[] = [];
			try {
				changedFiles =
					(await github.pullRequestFiles?.(
						context.token,
						context.repository,
						input.number,
					)) ?? [];
			} catch {
				// Non-fatal: completeness manifest degrades cleanly if GitHub file listing fails.
			}
			return ok({
				pull: context.pull,
				directory: context.found.directory ?? null,
				changedFiles,
				baseSha: base?.commit ?? null,
				environment:
					context.from ??
					(context.run?.request.target.kind === "preview"
						? context.run.request.target.environment
						: null),
				preview: record ?? null,
				/** What blocks its preview (`previewProblems`), or why it is not on this pull request's base. */
				problems: record
					? [
							// Only a preview made from this project's source is moved to the new base; one made from another is left as its own problem says.
							...(context.from &&
							record.environment !== context.from &&
							madeFromCurrentSource
								? [
										`Preview ${record.name} belongs to environment ${record.environment}; this pull request now targets ${context.from}'s branch. It is removed, then deployed on ${context.from}.`,
									]
								: []),
							...(await previewProblems(
								await listRuns(),
								input.project,
								record,
								await hostPort.records.listResources(input.project),
							)),
							// Not ready while the records cannot vouch for the access it was deployed with.
							...context.accessProblems.map((drift) =>
								accessProblem(record.name, drift),
							),
						]
					: [],
				cleanup:
					context.run?.request.action === "destroy"
						? presentRun(context.run)
						: null,
				deploy: context.run ? presentRun(context.run) : null,
				ready: context.ready,
				approval: approved ? saved : null,
				/** The preview's deployment-settings revision now: what an approval holds. */
				settingsRevision: context.revision ?? null,
				changes: after ? diffProvisionedResources(before, after) : [],
				comparisonAvailable: !!after,
				catalogFingerprint: reviewReceipt?.catalogFingerprint ?? null,
				baseCatalogFingerprint: base?.catalogFingerprint ?? null,
				migrations:
					reviewReceipt?.databases.map((d) => ({
						name: d.name,
						applied: d.applied ?? [],
					})) ?? [],
			});
		} catch (error) {
			return fail("unavailable", (error as Error).message);
		}
	},
);
export const approvePullRequest = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/projects/:project/pulls/:number/approve",
		errors: { unauthorized: 401, forbidden: 403, changed: 409 },
	},
	async (input: {
		readonly project: string;
		readonly number: number;
		readonly runId: string;
		readonly sha: string;
		/** The deployment-settings revision the review showed. */
		readonly settingsRevision: string;
	}) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		try {
			return ok({
				approval: await approve(
					input.project,
					input.number,
					input.runId,
					input.sha,
					input.settingsRevision,
					auth.value?.identity ?? "console",
				),
			});
		} catch (error) {
			return fail("changed", (error as Error).message);
		}
	},
);
export const mergePullRequest = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/projects/:project/pulls/:number/merge",
		errors: { unauthorized: 401, forbidden: 403, rejected: 409 },
	},
	async (input: {
		readonly project: string;
		readonly number: number;
		readonly sha: string;
	}) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		try {
			const c = await reviewContext(input.project, input.number);
			const approval = await readApproval(input.project, input.number);
			if (c.pull.sha !== input.sha || !approvalHolds(approval, c))
				return fail("rejected", "Approve the current preview before merging.");
			const result = await github.mergePullRequest(
				c.token,
				c.repository,
				input.number,
				input.sha,
			);
			if (!result.merged) return fail("rejected", result.message);
			return ok(result);
		} catch (error) {
			return fail("rejected", (error as Error).message);
		}
	},
);
export const deployPullRequest = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/projects/:project/pulls/:number/deploy",
		errors: { unauthorized: 401, forbidden: 403, unavailable: 422 },
	},
	async (input: { readonly project: string; readonly number: number }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		if (isLocalDemoMode()) {
			return fail(
				"unavailable",
				"Preview redeployment is disabled in local demo mode (the seeded preview is already live).",
			);
		}
		try {
			const c = await reviewContext(input.project, input.number);
			if (!c.from)
				return fail(
					"unavailable",
					"Enable PR previews on the environment tracking this PR's target branch.",
				);
			await queuePull(c.found, c.pull, true);
			return ok({ queued: true });
		} catch (error) {
			return fail("unavailable", (error as Error).message);
		}
	},
);
export const protectEnvironment = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/projects/:project/environments/:environment/protect",
		errors: { unauthorized: 401, forbidden: 403, unavailable: 422 },
	},
	async (input: { readonly project: string; readonly environment: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		try {
			const found = await project(input.project);
			const token = await appToken();
			const app = await githubStore.app();
			const { environments } = await readDocument(input.project);
			const spec = environments[input.environment];
			if (
				!found?.repository ||
				!token ||
				!app ||
				!spec?.branch ||
				!spec.previews
			)
				return fail(
					"unavailable",
					"Connect GitHub and enable previews on this branch environment first.",
				);
			const checks: string[] = [];
			for (const other of await projectsOn(found.repository))
				if (
					Object.values((await readDocument(other.name)).environments).some(
						(e) => e.branch === spec.branch && e.previews,
					)
				)
					checks.push(checkName(other.name));
			await github.protectBranch(
				token,
				found.repository,
				spec.branch,
				app.id,
				checks,
			);
			return ok({ protected: true, branch: spec.branch });
		} catch (error) {
			return fail(
				"unavailable",
				`GitHub could not protect this branch. The App needs Administration permission and repository ruleset support. ${(error as Error).message}`,
			);
		}
	},
);
