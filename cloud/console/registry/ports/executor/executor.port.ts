import type { ConsoleResourceJob, ConsoleWorkerSnapshot } from "telos/platform";
import { port } from "telos/port";
import type { BuildSearch } from "~registry/domain/execution.ts";

export type StartInput = {
	readonly job: string;
	/** The frozen inputs of a deploy. Absent for work that reads no repository, such as provisioning a resource. */
	readonly snapshot?: ConsoleWorkerSnapshot;
	/** For a resource job: the instance and owner it works on, as the console resolved them. */
	readonly resourceJob?: ConsoleResourceJob;
	readonly project: string;
	/** Where the build fetches its source tarball: a URL needing no credentials, briefly, or an object in the workspace bucket. */
	readonly sourceUrl: string;
	/** Where telos.app.ts lives inside the tarball. */
	readonly directory: string;
	/** The `telos ...` arguments to run there. */
	readonly command: string;
	/**
	 * Run in the light environment: it starts in seconds rather than a
	 * minute, but stops after 15 minutes and has no container tools. For
	 * short work that needs neither, never for a deploy.
	 */
	readonly light?: boolean;
};

export type Started = { readonly buildId: string; readonly logsUrl?: string };

/**
 * The executor's answer to one start request: the build it started (or
 * found already started for the job), or a refusal that proves the request
 * started nothing, with the HTTP status it was refused with. The adapter
 * alone decides what proves that. When nothing does (no answer, an
 * answer that may follow an earlier attempt that was accepted, or any
 * other error) `start` throws: the outcome is unknown.
 */
export type StartOutcome =
	| { readonly status: "started"; readonly build: Started }
	| {
			readonly status: "refused";
			readonly httpStatus: number;
			readonly reason: string;
	  };

/** What a search for one job's build found (`Executor.find`). */
export type Search = BuildSearch;

export type FindInput = {
	readonly job: string;
	readonly project: string;
	/** When the job began: no build of it can be older. */
	readonly since: string;
	/** When it last asked for its build: a build accepted just now may not be listed yet. */
	readonly requestedAt: string;
};

export type BuildState =
	| { readonly status: "running"; readonly phase?: string }
	| { readonly status: "succeeded" }
	| { readonly status: "failed"; readonly error: string };

/** Where jobs run: a CodeBuild project in the host account, created on first use. */
export interface Executor {
	/** Throws only when whether a build started is unknown (`StartOutcome`). */
	start(input: StartInput): Promise<StartOutcome>;
	/**
	 * Look for the build started for `job` (by the job's identity, as
	 * `start` recorded it), in either of the project's environments.
	 * `absent` only when every build since `since` was looked at and none
	 * was the job's, and enough time has passed since `requestedAt` for an
	 * accepted build to be listed; otherwise `unknown`. Throws only as
	 * `unknown` would say.
	 */
	find(input: FindInput): Promise<Search>;
	/**
	 * Telos itself as a source tarball, which `telos console install` put in
	 * the workspace: what runs work that belongs to no repository.
	 */
	toolsSource(): { readonly sourceUrl: string; readonly directory: string };
	status(buildId: string): Promise<BuildState>;
	/** The last lines of a build's log. */
	logs(buildId: string, limit?: number): Promise<readonly string[]>;
}

export const executor = port<Executor>("Executor", {
	default: async () =>
		new (await import("./executor.codebuild.ts")).CodeBuildExecutor(),
	local: async () =>
		process.env.TELOS_CONSOLE_DEMO === "1" && !process.env.TELOS_CONSOLE_HOST
			? new (await import("./executor.fake.ts")).FakeExecutor()
			: new (await import("./executor.codebuild.ts")).CodeBuildExecutor(),
	test: async () => new (await import("./executor.fake.ts")).FakeExecutor(),
});
