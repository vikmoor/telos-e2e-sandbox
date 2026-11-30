import { api, fail, ok } from "telos/api";
import { authorize } from "~registry/access/authorize.ts";
import { normalizeCatalog } from "~registry/domain/catalog.ts";
import { readDocument } from "../config/documents.ts";
import { heldBy } from "../deploys/waiting.ts";
import { environmentTarget } from "../environments/target.ts";
import { admitWork } from "../projects/admission.ts";
import { listResourceJobs } from "./jobs.ts";
import { type ReadinessIssue, readinessIssues } from "./readiness.ts";
import {
	environmentSource,
	failInspectionByOperator,
	inspectionCatalog,
	presentInspection,
	readInspection,
	requestInspection,
} from "./requirements.ts";

export const getRequirements = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects/:project/environments/:environment/requirements",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async (input: { readonly project: string; readonly environment: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const target = await environmentTarget(input.project, input.environment);
		const source = await environmentSource(input.project, target);
		const inspection = source ? await readInspection(source) : undefined;
		const catalog = source ? await inspectionCatalog(source) : undefined;
		const { config } = await readDocument(input.project);
		const jobs = await listResourceJobs();
		const issues: readonly ReadinessIssue[] =
			catalog && config
				? await readinessIssues(input.project, target, config, catalog, {
						jobs,
					})
				: [];
		const problems = issues.map((found) => found.message);
		// What a deploy asked for now would wait for, by the worker's rule: every piece of the
		// project's resource work holding its deploys, here or in another of its environments.
		const waitsFor = heldBy(input.project, jobs);
		return ok({
			source: source ?? null,
			inspection: inspection ? presentInspection(inspection) : null,
			catalog: catalog ? normalizeCatalog(catalog) : null,
			problems,
			/** The same problems, each with what it is about, so a page need not read the words. */
			issues,
			waitsFor,
			ready: !!catalog && problems.length === 0,
		});
	},
);

export const readRequirements = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/projects/:project/environments/:environment/requirements",
		errors: { unauthorized: 401, forbidden: 403, unavailable: 422 },
	},
	async (input: { readonly project: string; readonly environment: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		// No new reading for a project being forgotten.
		await admitWork(input.project);
		const source = await environmentSource(
			input.project,
			await environmentTarget(input.project, input.environment),
		);
		if (!source)
			return fail(
				"unavailable",
				"Connect a repository and configure this environment's branch first.",
			);
		return ok({
			inspection: presentInspection(await requestInspection(source, true)),
		});
	},
);

/**
 * Mark a reading of requirements in flight as failed, by the one rule for
 * ending work in flight (`failInspectionByOperator`): one that has asked
 * for no build is cancelled; one whose build could be neither found nor
 * shown not to exist is forced. Either releases its project, and a deploy
 * waiting on it fails; retrying that deploy, or Read requirements, reads
 * the commit again. Refused for any other, which ends on its own.
 */
export const failInspection = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/projects/:project/inspections/:id/fail",
		errors: { unauthorized: 401, forbidden: 403, notStuck: 409 },
	},
	async (input: { readonly project: string; readonly id: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const ended = await failInspectionByOperator(input.project, input.id);
		if (!ended)
			return fail(
				"notStuck",
				"Only a reading of requirements that has not asked for its build, or whose build cannot be found, can be marked as failed; this one ends on its own.",
			);
		return ok({
			inspection: presentInspection(ended.inspection),
			act: ended.act,
		});
	},
);
