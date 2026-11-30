import { api, fail, ok } from "telos/api";
import {
	forgettingProblem,
	sameRepository,
	sameSource,
	sourceLabel,
} from "telos/platform";
import { authorize } from "~registry/access/authorize.ts";
import { validName } from "~registry/domain/names.ts";
import { github } from "~registry/ports/github/github.port.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import { installationToken } from "../connections/github.api.ts";
import { listRuns } from "../deploys/runs.ts";
import {
	previewMadeFrom,
	previewSource,
	requestSource,
} from "../deploys/sources.ts";
import {
	createProjectRecord,
	forgetProject,
	listProjects,
	normalizeDirectory,
	type ProjectView,
	project,
	REPOSITORY,
	type SourceChange,
	setProjectSource,
	viewProject,
	viewProjectRecord,
} from "./projects.ts";

/** Every project the workspace knows: created here, set up from the CLI, or seen through a deploy. */
export const listProjectsApi = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async () => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const projects: readonly ProjectView[] = (await listProjects()).map(
			viewProject,
		);
		return ok({ projects });
	},
);

/**
 * Create a project. With a repository it is an application: its code
 * declares what it needs. Without one it is a place to keep resources
 * until an application is connected.
 */
export const createProject = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/projects",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			invalidName: 422,
			exists: 409,
		},
	},
	async (input: {
		readonly name: string;
		readonly repository?: string;
		readonly directory?: string;
	}) => {
		const auth = await authorize("admin");
		if (!auth.ok) return auth;
		const name = validName(input.name);
		if (!name.ok) return name;
		const found = await project(name.value);
		// Its name stays reserved until forgetting it has finished: removing it again finishes it.
		if (found && !found.recovered && found.lifecycle.state === "forgetting")
			return fail("exists", forgettingProblem(name.value));
		if (found) return fail("exists", `${name.value} already exists`);
		const exists = async () => {
			const now = await project(name.value);
			return fail(
				"exists",
				now && !now.recovered && now.lifecycle.state === "forgetting"
					? forgettingProblem(name.value)
					: `${name.value} already exists`,
			);
		};
		if (!input.repository) {
			if (input.directory)
				return fail("invalidName", "A directory needs a repository.");
			const created = await createProjectRecord({ name: name.value });
			return created
				? ok({ project: viewProjectRecord(created) })
				: await exists();
		}
		const { repository } = input;
		if (!REPOSITORY.test(repository))
			return fail("invalidName", "Repository must be owner/name");
		const token = await installationToken();
		if (
			!token ||
			!(await github.installationRepositories(token)).some((repo) =>
				sameRepository(repo.fullName, repository),
			)
		)
			return fail(
				"invalidName",
				"Select a repository available to the workspace GitHub App.",
			);
		let directory: string;
		try {
			directory = normalizeDirectory(input.directory ?? ".");
		} catch (error) {
			return fail("invalidName", (error as Error).message);
		}
		const created = await createProjectRecord({
			name: name.value,
			repository: input.repository,
			directory,
		});
		return created
			? ok({ project: viewProjectRecord(created) })
			: await exists();
	},
);

/**
 * Set where a project's code lives. Repository links cannot be cleared.
 * Pointing it at another repository or directory is a source change
 * (`SourceChange`): the response says so, and which pull requests'
 * previews were made from the old source and are left to expire.
 */
export const setProjectRepository = api(
	{
		mode: "command",
		expose: true,
		method: "PUT",
		path: "/projects/:project/repository",
		errors: { unauthorized: 401, forbidden: 403, invalidName: 422 },
	},
	async (input: {
		readonly project: string;
		readonly repository: string;
		readonly directory?: string;
	}) => {
		const auth = await authorize("admin");
		if (!auth.ok) return auth;
		const name = validName(input.project);
		if (!name.ok) return name;
		if (!input.repository || !REPOSITORY.test(input.repository))
			return fail("invalidName", "Repository must be owner/name");
		const token = await installationToken();
		if (
			!token ||
			!(await github.installationRepositories(token)).some((repo) =>
				sameRepository(repo.fullName, input.repository),
			)
		)
			return fail(
				"invalidName",
				"Select a repository available to the workspace GitHub App.",
			);
		let directory: string;
		try {
			directory = normalizeDirectory(input.directory ?? ".");
		} catch (error) {
			return fail("invalidName", (error as Error).message);
		}
		const found = await project(name.value);
		if (found && !found.recovered && found.lifecycle.state === "forgetting")
			return fail("invalidName", forgettingProblem(name.value));
		const { record, change } = await setProjectSource({
			name: name.value,
			...(input.repository ? { repository: input.repository } : {}),
			directory,
		});
		return ok({
			project: viewProjectRecord(record),
			...(change
				? { sourceChange: await describeSourceChange(name.value, change) }
				: {}),
		});
	},
);

/** What pointing a project at another source means now, for the person who did it (see `SourceChange`). */
async function describeSourceChange(project: string, change: SourceChange) {
	const runs = await listRuns();
	// Pull requests' previews made from anything but the new source: none of the new source's pull requests deploys to them.
	const previews = (await hostPort.records.listPreviews(project))
		.filter(
			(record) =>
				record.origin === "pr" &&
				!previewMadeFrom(previewSource(record), change.to),
		)
		.map((record) => record.name)
		.sort();
	// Automatic deploys still queued from the old source do not start (`staleSourceProblem`).
	const stale = runs.filter(
		(run) =>
			run.request.project === project &&
			run.status === "queued" &&
			(run.trigger.kind === "push" || run.trigger.kind === "pull") &&
			!sameSource(requestSource(run.request), change.to),
	).length;
	return {
		from: change.from,
		to: change.to,
		previews,
		summary: `${project} now deploys ${sourceLabel(change.to)}, not ${sourceLabel(change.from)}. Environments that deploy on push deploy it on the next pass; others on their next deploy.${
			previews.length > 0
				? ` Previews ${previews.join(", ")} were made from ${sourceLabel(change.from)}: no pull request deploys to them any more, and each is removed when it expires or its own pull request closes, or by hand on its page (Remove preview).`
				: ""
		}${
			stale > 0
				? ` ${stale === 1 ? "One automatic deploy" : `${stale} automatic deploys`} queued from the source before will not run: the new source deploys instead.`
				: ""
		}`,
	};
}

/**
 * Forget a project that owns nothing: no environment (configured, deployed,
 * or holding resources), no preview, no resource instance, and no deploy,
 * resource job, or requirements reading in flight. Forgetting is a
 * lifecycle transition (`forgetProject`): the project is first marked as
 * being removed, which reserves its name and admits no new work, then
 * what the console kept of it is removed, then its record. Asked again of
 * a project still being removed (one whose removal was cut short), it
 * resumes the removal.
 */
export const removeProjectApi = api(
	{
		mode: "command",
		expose: true,
		method: "DELETE",
		path: "/projects/:project",
		errors: { unauthorized: 401, forbidden: 403, deployed: 409 },
	},
	async (input: { readonly project: string }) => {
		const auth = await authorize("admin");
		if (!auth.ok) return auth;
		const problems = await forgetProject(input.project);
		if (problems.length > 0)
			return fail(
				"deployed",
				`${input.project} still has environments; remove them first`,
				problems,
			);
		return ok(undefined);
	},
);

/** The application name declared in a repository directory's telos.app.ts, for pre-filling a new project. */
export const detectProject = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/github/repositories/:owner/:name/project",
		errors: { unauthorized: 401, forbidden: 403, notInstalled: 404 },
	},
	async (input: {
		readonly owner: string;
		readonly name: string;
		readonly directory?: string;
	}) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const token = await installationToken();
		if (!token)
			return fail(
				"notInstalled",
				"Install the GitHub App on a repository first",
			);
		const repository = `${input.owner}/${input.name}`;
		const branch =
			(await github.installationRepositories(token)).find((r) =>
				sameRepository(r.fullName, repository),
			)?.defaultBranch ?? "main";
		const directory = normalizeDirectory(input.directory ?? ".");
		const path = `${directory === "." ? "" : `${directory}/`}telos.app.ts`;
		const source = await github.fileContent(token, repository, branch, path);
		const match = source
			? /name:\s*["'`]([a-z][a-z0-9-]*)["'`]/u.exec(source)
			: null;
		const declared: string | null = match?.[1] ?? null;
		return ok({ name: declared, branch });
	},
);
