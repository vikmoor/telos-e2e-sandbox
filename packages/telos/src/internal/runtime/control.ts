import { type AuditRequest, inspectAudit } from "../../audit/inspect.ts";
import type { Mailer } from "../../email/index.ts";
import type { EventStore } from "../../events/store.ts";
import type { EnqueueOptions, JobStatus } from "../../jobs/index.ts";
import type { JobStore } from "../../jobs/store.ts";
import { continueTrace } from "../../trace/index.ts";
import { endpointContract, endpointContracts } from "./index.ts";
import {
	captureInvocation,
	enqueue,
	execute,
	type InvocationResult,
} from "./invoke.ts";

/** Trusted control-plane requests. Never mount this dispatcher on a public HTTP route. */
export type ControlRequest =
	| AuditRequest
	| { action: "list" }
	| { action: "describe"; operation: string }
	| {
			action: "invoke";
			traceparent?: string | undefined;
			operation: string;
			input?: unknown;
			background?: boolean;
			options?: EnqueueOptions;
	  }
	| { action: "mail.inspect"; mailer: string; id: string }
	| { action: "jobs.list"; status?: JobStatus }
	| { action: "jobs.inspect" | "jobs.retry"; id: string }
	| { action: "jobs.prune"; before: number }
	| { action: "jobs.drain" }
	| { action: "schedules.list" }
	| { action: "schedules.run"; schedule: string }
	| { action: "schedules.inspect"; schedule?: string; limit?: number }
	| {
			action: "schedules.preview" | "schedules.backfill";
			schedule: string;
			from: number;
			to: number;
	  }
	| { action: "events.list"; topic?: string; failed?: boolean; limit?: number }
	| {
			action: "events.inspect" | "events.retry" | "events.discard";
			id: string;
			subscription?: string;
	  }
	| { action: "events.deliveries"; subscription?: string; limit?: number }
	| { action: "events.summary"; subscription?: string }
	| { action: "events.drain"; subscription?: string; summary?: boolean }
	| { action: "events.replay"; id: string; subscription: string }
	| { action: "events.prune" };

export async function control(
	request: ControlRequest,
	jobs?: JobStore,
	events?: EventStore,
	mailers: readonly Mailer[] = [],
	databases: readonly { name: string; auditLogs?: readonly string[] }[] = [],
): Promise<InvocationResult> {
	return captureInvocation(async () => {
		switch (request.action) {
			case "audit.inspect":
			case "audit.list":
				return inspectAudit(request, databases);
			case "mail.inspect": {
				const mailer = mailers.find(({ name }) => name === request.mailer);
				if (!mailer)
					throw new Error(
						`Mailer "${request.mailer}" is unavailable on this runtime.`,
					);
				const status = await mailer.status({
					id: request.id,
					mailer: request.mailer,
				});
				if (!status)
					throw new Error(
						`Email "${request.id}" was not found for "${request.mailer}".`,
					);
				return status;
			}
			case "list":
				return endpointContracts().filter((c) => c.mode !== "raw");
			case "describe":
				return endpointContract(request.operation);
			case "invoke": {
				const contract = endpointContract(request.operation);
				return continueTrace(request.traceparent, () =>
					request.background
						? enqueue(contract, request.input, request.options)
						: execute(contract, request.input),
				);
			}
			case "events.list":
			case "events.deliveries":
			case "events.summary":
			case "events.inspect":
			case "events.retry":
			case "events.discard":
			case "events.replay":
			case "events.prune":
			case "events.drain": {
				if (!events) throw new Error("This app has no topics.");
				switch (request.action) {
					case "events.list":
						return events.list(request);
					case "events.deliveries":
						return events.deliveries(request.subscription, request.limit);
					case "events.summary":
						return events.summary(request.subscription);
					case "events.inspect":
						return events.inspect(request.id, request.subscription);
					case "events.retry":
						return events.resolveDelivery(
							request.id,
							"retry",
							request.subscription,
						);
					case "events.discard":
						return events.resolveDelivery(
							request.id,
							"discard",
							request.subscription,
						);
					case "events.replay":
						return events.replay(request.id, request.subscription);
					case "events.prune":
						return events.prune();
					case "events.drain":
						return events.drainReport(request.subscription, request.summary);
					default:
						throw new Error("Unknown event action.");
				}
			}
			default: {
				if (!jobs) throw new Error("This app has no background commands.");
				switch (request.action) {
					case "schedules.run":
						return jobs.schedules.run(request.schedule);
					case "schedules.list":
						return jobs.schedules.list();
					case "schedules.inspect":
						return jobs.schedules.inspect(request.schedule, request.limit);
					case "schedules.preview":
					case "schedules.backfill":
						return jobs.schedules.backfill(
							request.schedule,
							request.from,
							request.to,
							request.action === "schedules.backfill",
						);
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
