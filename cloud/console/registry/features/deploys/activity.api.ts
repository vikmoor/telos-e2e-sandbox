import { stripVTControlCharacters } from "node:util";
import { api, fail, ok } from "telos/api";
import { targetEnvironment } from "telos/platform";
import { authorize } from "~registry/access/authorize.ts";
import { executor } from "~registry/ports/executor/executor.port.ts";
import { readInspection } from "../resources/requirements.ts";
import { readHistory } from "./history.ts";
import { listRuns, presentRun } from "./runs.ts";

export const deployActivity = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects/:project/deploys/:id/activity",
		errors: { unauthorized: 401, forbidden: 403, notFound: 404 },
	},
	async (input: { readonly project: string; readonly id: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const run = (await listRuns()).find(
			(r) => r.id === input.id && r.request.project === input.project,
		);
		const deploy = run
			? presentRun(run)
			: (await readHistory(input.project)).find((r) => r.id === input.id);
		if (!deploy) return fail("notFound", "Deployment not found.");
		// An archived bulk cleanup had no single target; it removed previews.
		const action = deploy.kind === "reap" ? "destroy" : deploy.action;
		const target = deploy.kind === "reap" ? undefined : deploy.target;
		const stopped = deploy.kind === "run" ? deploy.phase : undefined;
		let phase: string =
			deploy.status === "succeeded"
				? action === "destroy"
					? "Removed"
					: "Ready"
				: deploy.status === "failed"
					? stopped === "configuration"
						? "Configuration required"
						: "Failed"
					: deploy.status === "queued"
						? "Queued"
						: "Preparing build";
		let buildId = deploy.buildId;
		if (run && !buildId && stopped === "requirements") {
			const inspection = await readInspection({
				project: input.project,
				repository: run.request.source.repository,
				directory: run.request.source.directory,
				sha: run.request.source.sha,
			});
			buildId =
				inspection && inspection.status !== "queued"
					? inspection.buildId
					: undefined;
			if (deploy.status === "running") phase = "Reading requirements";
		}
		let logError: string | null = null;
		let lines: readonly string[] = [];
		if (buildId) {
			try {
				lines = await executor.logs(buildId, 200);
			} catch {
				logError = "Logs are temporarily unavailable. Try again.";
			}
			if (deploy.status === "running" && deploy.buildId) {
				try {
					const state = await executor.status(buildId);
					phase =
						state.status === "succeeded"
							? "Recording result"
							: state.status === "failed"
								? "Recording failure"
								: state.phase === "PRE_BUILD"
									? action === "destroy"
										? "Preparing cleanup"
										: "Running tests"
									: state.phase === "BUILD"
										? action === "destroy"
											? "Removing resources"
											: "Deploying resources"
										: state.phase === "POST_BUILD" ||
												state.phase === "UPLOAD_ARTIFACTS" ||
												state.phase === "COMPLETED"
											? "Recording result"
											: "Preparing build";
				} catch {
					logError ??= "Build status is temporarily unavailable. Try again.";
				}
			}
		}
		return ok({
			phase,
			status: deploy.status,
			error: deploy.error ? stripVTControlCharacters(deploy.error) : null,
			logError,
			lines: lines.map(stripVTControlCharacters).join("\n").slice(-64000),
			hasBuild: !!buildId,
			environment: target ? targetEnvironment(target) : "",
			canRetry:
				!!run &&
				deploy.status === "failed" &&
				(action === "deploy" ||
					(await listRuns()).find(
						(r) =>
							r.request.project === input.project &&
							r.request.target.name === target?.name,
					)?.id === deploy.id),
		});
	},
);
