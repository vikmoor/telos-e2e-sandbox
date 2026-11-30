import type { registry } from "~telos/browser";
import type { Connections } from "../connections.ts";

type Instances = Awaited<ReturnType<typeof registry.environmentInstances>>;
export type Resource = Instances["resources"][number];
export type Binding = Instances["bindings"][number];
export type Tone = "accent" | "ok" | "warn" | "bad" | undefined;

/** A database the person runs themselves: Telos reaches it but never creates, copies, or deletes it. */
export const isExternal = (resource: Resource) =>
	resource.provider === "external";

/**
 * What a resource was created through, by the name people gave it: its
 * connection ("Connection Work"), or, for AWS with none, the workspace's
 * own account. The glossary keeps the two apart on purpose: a connection
 * is one account or key connected to the workspace, and an AWS spec that
 * names none uses the workspace's own account through no connection. An
 * external database says its host.
 */
export function accountLabel(
	resource: Resource,
	connections: Connections,
): string {
	if (resource.connection) {
		const found = connections.find((c) => c.id === resource.connection);
		return `Connection ${found?.label ?? found?.name ?? resource.connection}`;
	}
	if (isExternal(resource)) return resource.details.host ?? "";
	return resource.provider === "aws" ? "Workspace AWS account" : "";
}

/** What a queued and a running job on a resource are called. */
const JOB_WORDS: Record<
	NonNullable<Resource["job"]>["action"],
	readonly [string, string]
> = {
	create: ["Waiting to be created", "Creating"],
	destroy: ["Waiting to be deleted", "Deleting"],
	adopt: ["Waiting to be added", "Adding"],
	replace: ["Waiting to change URL", "Changing URL"],
	forget: ["Waiting to be removed", "Removing"],
};

/** What is happening to a resource right now, in the page's words. */
export function phaseOf(resource: Resource): {
	readonly tone: Tone;
	readonly label: string;
	/** Work is queued or running, so the page keeps refreshing. */
	readonly working: boolean;
	/**
	 * `create` can be retried; `delete` is tried again with Delete;
	 * `connection` is work on an external database that did not happen,
	 * tried again by entering its URL or removing it again.
	 */
	readonly failed: "create" | "delete" | "connection" | null;
	readonly error: string | null;
} {
	const job = resource.job;
	const idle = { working: false, failed: null, error: null } as const;
	// Asked to be deleted while it is still being created: the delete waits for the create.
	if (deleteQueued(resource))
		return {
			...idle,
			working: true,
			tone: "warn",
			label: isExternal(resource)
				? "Removed once added"
				: "Deleted once created",
		};
	if (job && (job.status === "queued" || job.status === "running")) {
		const [waiting, doing] = JOB_WORDS[job.action];
		return {
			...idle,
			working: true,
			tone: job.status === "queued" ? "warn" : "accent",
			label: job.status === "queued" ? waiting : doing,
		};
	}
	// Recording an external database failed: nothing was recorded, so there is nothing to retry or remove.
	if (resource.status === "failed" && job?.action === "adopt")
		return {
			working: false,
			tone: "bad",
			label: "Could not add",
			failed: "connection",
			error: resource.error,
		};
	// A failure says what failed: a failed delete is tried again with Delete, never created again.
	if (resource.status === "failed")
		return {
			working: false,
			tone: "bad",
			label:
				resource.during === "destroy" ? "Could not delete" : "Could not create",
			failed: resource.retry.create ? "create" : "delete",
			error: resource.error,
		};
	// Replacing or forgetting an external database failed: it is as it was, and still in use.
	if (job?.status === "failed" && job.action === "replace")
		return {
			working: false,
			tone: "warn",
			label: "Connection not changed",
			failed: "connection",
			error: job.error ?? null,
		};
	// A delete or removal that ended having done nothing (cancelled before it began) leaves it as it was.
	const undone = job?.status === "failed" && job.didNothing === true;
	if (job?.status === "failed" && job.action === "forget" && !undone)
		return {
			working: false,
			tone: "bad",
			label: "Could not remove",
			failed: "connection",
			error: job.error ?? null,
		};
	if (job?.status === "failed" && job.action === "destroy" && !undone)
		return {
			working: false,
			tone: "bad",
			label: "Could not delete",
			failed: "delete",
			error: job.error ?? null,
		};
	if (job?.status === "failed" && resource.status !== "ready")
		return {
			working: false,
			tone: "bad",
			label: "Could not create",
			failed: "create",
			error: job.error ?? null,
		};
	if (resource.status === "ready")
		return { ...idle, tone: "ok", label: "Ready" };
	if (resource.status === "destroying")
		return { ...idle, working: true, tone: "accent", label: "Deleting" };
	return {
		...idle,
		working: true,
		tone: "accent",
		label: resource.status === "pending" ? "Waiting to be created" : "Creating",
	};
}

export const BINDING_STATE: Record<
	Binding["state"],
	{ readonly tone: Tone; readonly label: string }
> = {
	bound: { tone: "ok", label: "Ready" },
	pending: { tone: "accent", label: "Being created" },
	failed: { tone: "bad", label: "Could not create" },
	"removal-failed": { tone: "bad", label: "Could not delete" },
	missing: { tone: "warn", label: "No database" },
	shared: { tone: "ok", label: "Shares the base's" },
	"to-create": { tone: undefined, label: "Copied on its next deploy" },
	"to-resume": { tone: "accent", label: "Finished on next deploy" },
	foreign: { tone: "bad", label: "Someone else's" },
	conflict: { tone: "bad", label: "Answers another name too" },
};

/** Whether a resource is going: its record says it is being deleted, or work to delete or forget it is queued or running, now or once it is created. */
export function beingDeleted(resource: Resource): boolean {
	const job = resource.job;
	return (
		resource.status === "destroying" ||
		deleteQueued(resource) ||
		(job !== null &&
			(job.status === "queued" || job.status === "running") &&
			(job.action === "destroy" || job.action === "forget"))
	);
}

/** Whether a delete waits behind its create: asked for while it was still being created. */
export function deleteQueued(resource: Resource): boolean {
	const next = resource.next;
	return (
		next !== null &&
		(next.status === "queued" || next.status === "running") &&
		(next.action === "destroy" || next.action === "forget")
	);
}

/** Whether a resource is still being made: work to create or record it is queued or running. */
export function beingCreated(resource: Resource): boolean {
	const job = resource.job;
	return (
		job !== null &&
		(job.status === "queued" || job.status === "running") &&
		(job.action === "create" || job.action === "adopt")
	);
}
