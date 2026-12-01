import { BusinessError } from "../../api/error.ts";
import {
	API_META,
	type ApiContract,
	ApiError,
	validateApiInput,
} from "../../api/index.ts";
import type { EnqueueOptions, JobReceipt } from "../../jobs/index.ts";
import { runtimeSpan, traceparent } from "../../trace/index.ts";
import { validateWire } from "../wire/index.ts";
import {
	assertDirectExecutionAllowed,
	runBackgroundHandler,
} from "./background.ts";
import { assertWritable } from "./effects.ts";
import {
	loadEndpoint,
	remoteRuntimeOf,
	remoteTransport,
	resolveResource,
} from "./index.ts";
import { recordStoryboardInstant, traceStoryboardStep } from "./storyboard.ts";
import {
	assertNoUnitOfWork,
	currentUnitOfWork,
	recordInUnitOfWork,
} from "./transaction.ts";

export type InvocationResult =
	| { readonly ok: true; readonly value?: unknown }
	| {
			readonly ok: false;
			readonly kind: "invalid" | "rejected" | "failed";
			readonly error: {
				readonly code: string;
				readonly message: string;
				readonly details?: unknown;
			};
	  };

export const JOBS_RESOURCE = "telos.jobs";
export interface JobSubmitter {
	enqueue(
		contract: ApiContract,
		input: unknown,
		options?: EnqueueOptions,
	): Promise<JobReceipt>;
	/** Take jobs that committed through a database outbox. Idempotent by ID. */
	accept(
		entries: readonly {
			readonly id: string;
			readonly operation: string;
			readonly input: unknown;
			readonly submissionKey: string | null;
			readonly fingerprint: string;
			readonly maxAttempts: number;
		}[],
	): Promise<void>;
}

export function assertSubmissionKey(key: string | undefined): void {
	if (key !== undefined && (!key || key.length > 256))
		throw new ApiError(
			"bad_request",
			"Submission key must contain 1–256 characters.",
		);
}

export function validateInvocation(
	contract: ApiContract,
	input: unknown,
): void {
	if (contract.mode === "raw")
		throw new ApiError(
			"bad_request",
			"Raw HTTP endpoints cannot be invoked as operations.",
		);
	const issues = contract.request
		? validateWire(contract.request, input)
		: input === undefined
			? []
			: [{ path: "$", message: "This operation takes no input" }];
	if (issues.length)
		throw new ApiError("bad_request", "Invalid request", { details: issues });
}

/** Shared execution boundary; HTTP and generated clients retain their exception semantics. */
export async function execute(
	contract: ApiContract,
	input?: unknown,
): Promise<unknown> {
	return traceStoryboardStep(
		{
			kind: contract.mode === "query" ? "query" : "command",
			target: contract.address,
			...(input !== undefined ? { input } : {}),
		},
		async () => {
			assertNoUnitOfWork(contract.address);
			assertDirectExecutionAllowed(contract.background);
			validateInvocation(contract, input);
			const remote = remoteRuntimeOf(contract.address);
			if (remote) return executeRemote(remote, contract, input);
			const endpoint = await loadEndpoint(contract.address);
			return endpoint(input);
		},
	);
}

/** Run an endpoint that lives in another runtime, and bring its result or its error back as a local call would. */
async function executeRemote(
	runtime: string,
	contract: ApiContract,
	input: unknown,
): Promise<unknown> {
	const transport = remoteTransport();
	if (!transport)
		throw new Error(
			`${contract.address} runs in runtime "${runtime}", which this process cannot reach.`,
		);
	const result = await runtimeSpan(
		"runtime.client",
		contract.address,
		async () => {
			const parent = traceparent();
			return (await transport(runtime, {
				action: "invoke",
				operation: contract.address,
				...(parent ? { traceparent: parent } : {}),
				...(input === undefined ? {} : { input }),
			})) as InvocationResult;
		},
		{ destinationRuntime: runtime },
		(result) => (result.ok ? "ok" : result.kind),
	);
	if (result.ok) return result.value;
	const declared = (
		contract.errors as Readonly<Record<string, unknown>> | undefined
	)?.[result.error.code];
	const status =
		typeof declared === "number"
			? declared
			: typeof (declared as { status?: unknown } | undefined)?.status ===
					"number"
				? (declared as { status: number }).status
				: undefined;
	const options = {
		...(status === undefined ? {} : { status }),
		...(result.error.details === undefined
			? {}
			: { details: result.error.details }),
	};
	throw declared === undefined
		? new ApiError(result.error.code, result.error.message, options)
		: new BusinessError(result.error.code, result.error.message, options);
}

/** Internal worker dispatch. Nested calls still pass through the normal guarded entry point. */
export async function executeJob(
	contract: ApiContract,
	input?: unknown,
): Promise<unknown> {
	return traceStoryboardStep(
		{
			kind: "job",
			target: contract.address,
			...(input !== undefined ? { input } : {}),
		},
		async () => {
			assertNoUnitOfWork(contract.address);
			if (!contract.background)
				throw new Error("Background execution is not enabled.");
			validateInvocation(contract, input);
			return runBackgroundHandler(await loadEndpoint(contract.address), input);
		},
	);
}

export async function enqueue(
	contract: ApiContract,
	input?: unknown,
	options?: EnqueueOptions,
): Promise<JobReceipt> {
	assertWritable("enqueue background jobs");
	if (!contract.background)
		throw new ApiError(
			"bad_request",
			`${contract.address} does not enable background execution.`,
		);
	// Snapshot before asynchronous validation so callers cannot mutate the queued payload.
	const snapshot =
		input === undefined ? undefined : JSON.parse(JSON.stringify(input));
	validateInvocation(contract, snapshot);
	// An endpoint in another runtime checks its own input when its runtime's worker runs the job.
	if (!remoteRuntimeOf(contract.address)) {
		const endpoint = await loadEndpoint(contract.address);
		await validateApiInput(endpoint[API_META].input, snapshot);
	}
	const frame = currentUnitOfWork();
	const receipt = await runtimeSpan("enqueue", contract.address, async () =>
		frame
			? await (async () => {
					// Inside a unit of work the job is part of the transaction, not a call out of it.
					assertSubmissionKey(options?.key);
					return recordInUnitOfWork(frame, {
						operation: contract.address,
						input: snapshot ?? null,
						...(options?.key === undefined ? {} : { key: options.key }),
						fingerprint: contract.jobFingerprint ?? contract.fingerprint,
						maxAttempts: contract.background?.maxAttempts ?? 5,
					});
				})()
			: await resolveResource<JobSubmitter>(JOBS_RESOURCE).enqueue(
					contract,
					snapshot,
					options,
				),
	);
	recordStoryboardInstant({
		kind: "enqueue",
		target: contract.address,
		status: "ok",
		...(snapshot !== undefined ? { input: snapshot } : {}),
		output: receipt,
		meta: {
			via: frame ? "outbox" : "direct",
			...(options?.key ? { key: options.key } : {}),
		},
	});
	return receipt;
}

export async function captureInvocation(
	fn: () => Promise<unknown>,
): Promise<InvocationResult> {
	try {
		const value = await fn();
		return { ok: true, ...(value === undefined ? {} : { value }) };
	} catch (error) {
		if (error instanceof ApiError)
			return {
				ok: false,
				kind:
					error instanceof BusinessError
						? "rejected"
						: error.code === "bad_request"
							? "invalid"
							: error.status >= 500
								? "failed"
								: "rejected",
				error: error.toJSON().error,
			};
		return {
			ok: false,
			kind: "failed",
			error: {
				code: "internal",
				message: error instanceof Error ? error.message : String(error),
			},
		};
	}
}
