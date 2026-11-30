import { api, fail, ok } from "telos/api";
import {
	bindingProblems,
	type ConfigDocument,
	databaseBindingProblems,
	type EnvironmentSpec,
} from "telos/platform";
import { authorize } from "~registry/access/authorize.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import { readDocument } from "../config/documents.ts";
import { saveSettings } from "../config/settings.ts";
import { environmentTarget } from "../environments/target.ts";
import { declaredComponents } from "./declared.ts";
import { beingMade, beingRemoved, listResourceJobs } from "./jobs.ts";

/**
 * Say which resource answers each database the application declares in one
 * environment. The body replaces the environment's database bindings whole.
 * A name bound to the resource of the same name is the default and is not
 * written down. Saved as any other settings edit, so a stale revision
 * conflicts and pending approvals are invalidated.
 */
export const putBindings = api(
	{
		mode: "command",
		expose: true,
		method: "PUT",
		path: "/projects/:project/environments/:environment/bindings",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			noConfig: 404,
			invalidResource: 422,
			invalidConfig: 422,
			conflict: 409,
		},
	},
	async (input: {
		readonly project: string;
		readonly environment: string;
		/** Declared database name to resource name. */
		readonly databases: Readonly<Record<string, string>>;
		readonly revision: string;
	}) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const target = await environmentTarget(input.project, input.environment);
		if (target.kind === "preview")
			return fail(
				"invalidResource",
				"A preview takes its base environment's bindings. Change them there.",
			);
		const document = await readDocument(input.project);
		if (!document.config)
			return fail(
				"noConfig",
				document.problems[0] ??
					"Configure this environment in the console before binding resources.",
			);
		const environment = document.config.environments[input.environment];
		if (!environment)
			return fail(
				"noConfig",
				"No console-managed configuration for this environment.",
			);
		const problems = bindingProblems(
			{ databases: input.databases },
			`Environment "${input.environment}"`,
		);
		if (problems.length > 0)
			return fail("invalidConfig", problems.join("\n"), [...problems]);
		const databases = Object.fromEntries(
			Object.entries(input.databases).filter(
				([declared, resource]) => resource !== declared,
			),
		);
		// Each declared database needs a resource of its own: the names the code declares, or before it is read, the names given.
		const declared = await declaredComponents(input.project, target);
		const shared = databaseBindingProblems(
			declared?.databases ?? Object.keys(input.databases),
			{ databases },
			`Environment "${input.environment}"`,
		);
		if (shared.length > 0)
			return fail("invalidConfig", shared.join("\n"), [...shared]);
		// A name moved to a resource still being made (even one whose create job has written no
		// record yet: readiness then holds the deploy until it is ready, and names it if making it
		// fails) or one that failed is accepted; one moved to a resource never asked for here, or
		// to one being deleted or whose delete failed, is not (`targetRefusal` on the canvas says
		// each of these before it is asked). A binding left as it was is not judged again, so one whose
		// database went away never stops other names from being changed.
		const before = environment.bindings?.databases ?? {};
		const jobs = await listResourceJobs();
		for (const [declared, resource] of Object.entries(databases)) {
			if ((before[declared] ?? declared) === resource) continue;
			const key = {
				project: input.project,
				kind: "database" as const,
				name: resource,
				owner: target,
			};
			const record = await hostPort.records.getResource(
				input.project,
				input.environment,
				"database",
				resource,
			);
			if (record?.status === "destroying" || beingRemoved(key, jobs))
				return fail(
					"invalidResource",
					`${declared}: ${resource} is being deleted. Choose another database.`,
				);
			if (!record && !beingMade(key, jobs))
				return fail(
					"invalidResource",
					`${declared}: there is no database resource ${resource} in ${input.environment}. Add it first.`,
				);
			// Half deleted: its delete failed, and it is to be deleted again, not given new work. Its
			// record alone says so (what readiness reports as removal-failed): a delete that failed
			// before changing anything (refused because a deploy uses the database, say) leaves the
			// record as it was, and the database answers names as before.
			if (record?.status === "failed" && record.during === "destroy")
				return fail(
					"invalidResource",
					`${declared}: deleting ${resource} failed. Delete it again, or choose another database.`,
				);
		}
		const { bindings: _bindings, ...rest } = environment;
		const spec: EnvironmentSpec =
			Object.keys(databases).length > 0
				? { ...rest, bindings: { databases } }
				: rest;
		const next: ConfigDocument = {
			...document.config,
			environments: {
				...document.config.environments,
				[input.environment]: spec,
			},
		};
		const saved = await saveSettings(input.project, next, input.revision);
		if (!saved.ok) return saved;
		return ok({
			saved: true,
			revision: saved.value.revision,
			bindings: { databases },
		});
	},
);
