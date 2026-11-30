import type {
	BuildState,
	Executor,
	FindInput,
	Search,
	Started,
	StartInput,
	StartOutcome,
} from "./executor.port.ts";

/** An error as the AWS SDK throws it, with the HTTP status the service answered. */
export function serviceError(message: string, status: number): Error {
	return Object.assign(new Error(message), {
		$metadata: { httpStatusCode: status },
	});
}

export class FakeExecutor implements Executor {
	starts: StartInput[] = [];
	states = new Map<string, BuildState>();
	/**
	 * The next start fails with this before anything is accepted: an error
	 * shaped as a 4xx service answer (`serviceError`) is a refusal, as
	 * CodeBuild's is; anything else is thrown, the outcome unknown.
	 */
	failNext: string | Error | undefined;
	/** The next start is accepted, but its answer is lost: it throws this instead. */
	loseNext: string | undefined;
	/** Called once a new build is accepted, before the executor answers. */
	onAccept: ((job: string) => void) | undefined;
	/** While set, a search says neither found nor absent, with this reason. */
	findUnknown: string | undefined;
	/** Each search, by job. */
	finds: string[] = [];

	async start(input: StartInput): Promise<StartOutcome> {
		if (this.failNext) {
			const failure = this.failNext;
			this.failNext = undefined;
			const error = typeof failure === "string" ? new Error(failure) : failure;
			const status = (error as { $metadata?: { httpStatusCode?: number } })
				.$metadata?.httpStatusCode;
			if (status !== undefined && status >= 400 && status < 500)
				return { status: "refused", httpStatus: status, reason: error.message };
			throw error;
		}
		// As CodeBuild's idempotency: asking again for the same job's build answers with it.
		const index = this.starts.findIndex((start) => start.job === input.job);
		if (index >= 0) return { status: "started", build: this.started(index) };
		this.starts.push(input);
		const buildId = `build-${this.starts.length}`;
		this.states.set(buildId, { status: "running" });
		this.onAccept?.(input.job);
		if (this.loseNext) {
			const message = this.loseNext;
			this.loseNext = undefined;
			throw new Error(message);
		}
		return {
			status: "started",
			build: this.started(this.starts.length - 1),
		};
	}

	private started(index: number): Started {
		const buildId = `build-${index + 1}`;
		return { buildId, logsUrl: `https://logs.test/${buildId}` };
	}

	async find(input: FindInput): Promise<Search> {
		this.finds.push(input.job);
		if (this.findUnknown)
			return { status: "unknown", reason: this.findUnknown };
		const index = this.starts.findIndex((start) => start.job === input.job);
		return index >= 0
			? { status: "found", build: this.started(index) }
			: { status: "absent" };
	}

	toolsSource() {
		return {
			sourceUrl: "s3://test/tools/telos.tgz",
			directory: "cloud/console",
		};
	}

	/** While set, reading a build's state throws this. */
	statusFailure: Error | undefined;

	async status(buildId: string): Promise<BuildState> {
		if (this.statusFailure) throw this.statusFailure;
		return (
			this.states.get(buildId) ?? { status: "failed", error: "unknown build" }
		);
	}

	async logs(buildId: string): Promise<readonly string[]> {
		return [`log of ${buildId}`];
	}

	finish(buildId: string, state: BuildState): void {
		this.states.set(buildId, state);
	}
}
