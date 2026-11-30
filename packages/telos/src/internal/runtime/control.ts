import type { EnqueueOptions, JobStatus } from "../../jobs/index.ts";
import type { JobStore } from "../../jobs/store.ts";
import { endpointContract, endpointContracts } from "./index.ts";
import {
	captureInvocation,
	enqueue,
	execute,
	type InvocationResult,
} from "./invoke.ts";

/** Trusted control-plane requests. Never mount this dispatcher on a public HTTP route. */
export type ControlRequest =
	| { action: "list" }
	| { action: "describe"; operation: string }
	| {
			action: "invoke";
			operation: string;
			input?: unknown;
			background?: boolean;
			options?: EnqueueOptions;
	  }
	| { action: "jobs.list"; status?: JobStatus }
	| { action: "jobs.inspect" | "jobs.retry"; id: string }
	| { action: "jobs.prune"; before: number }
	| { action: "jobs.drain" };

export async function control(
	request: ControlRequest,
	jobs?: JobStore,
): Promise<InvocationResult> {
	return captureInvocation(async () => {
		switch (request.action) {
			case "list":
				return endpointContracts().filter((c) => c.mode !== "raw");
			case "describe":
				return endpointContract(request.operation);
			case "invoke": {
				const contract = endpointContract(request.operation);
				return request.background
					? enqueue(contract, request.input, request.options)
					: execute(contract, request.input);
			}
			default: {
				if (!jobs) throw new Error("This app has no background commands.");
				switch (request.action) {
					case "jobs.list":
						return jobs.list(request.status);
					case "jobs.inspect":
						return jobs.inspect(request.id);
					case "jobs.retry":
						return jobs.retry(request.id);
					case "jobs.prune":
						return jobs.prune(request.before);
					case "jobs.drain":
						return jobs.drain();
					default:
						throw new Error("Unknown control action.");
				}
			}
		}
	});
}
