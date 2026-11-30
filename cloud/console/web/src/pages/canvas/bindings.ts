import { beingDeleted } from "../resources/status.ts";
import type { Instances } from "./graph.ts";

type Binding = Instances["bindings"][number];
type Resource = Instances["resources"][number];

/** Which database answers each declared name: declared name to resource name. */
export type Answers = Readonly<Record<string, string>>;

export const answersOf = (
	bindings: readonly Pick<Binding, "declared" | "resource">[],
): Answers => Object.fromEntries(bindings.map((b) => [b.declared, b.resource]));

/** "A and B", "A, B and C". */
export const listWords = (names: readonly string[]) =>
	names.length < 2
		? names.join("")
		: `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** Whether two declared names would be answered by one database: the server refuses that (`databaseBindingProblems`). */
export const clashes = (answers: Answers) => {
	const seen = new Set<string>();
	for (const resource of Object.values(answers)) {
		if (seen.has(resource)) return true;
		seen.add(resource);
	}
	return false;
};

/** Why binding `name` to `resource` would be refused, and the change that would be accepted instead, if one is sensible. */
export type Refusal = {
	/** The declared names `resource` already answers. */
	readonly others: readonly string[];
	readonly reason: string;
	/**
	 * Bind `name` there and send the others back to the database of their own
	 * name: offered only when each was bound there on purpose (a database
	 * always answers its own name otherwise) and that clashes with nothing.
	 */
	readonly resolution: Answers | null;
};

/**
 * The rule the server applies when bindings are saved: once `name` is
 * answered by `resource`, no other declared name may be. A name is answered
 * by the database of its own name unless bound elsewhere, so a database
 * answers its own name until that name is bound away.
 */
export function bindRefusal(
	answers: Answers,
	name: string,
	resource: string,
): Refusal | null {
	const others = Object.entries(answers)
		.filter(([declared, answer]) => declared !== name && answer === resource)
		.map(([declared]) => declared);
	if (others.length === 0) return null;
	const change: Answers = {
		[name]: resource,
		...Object.fromEntries(others.map((other) => [other, other])),
	};
	const resolution =
		others.every((other) => other !== resource) &&
		!clashes({ ...answers, ...change })
			? change
			: null;
	return {
		others,
		reason: `${resource} already answers ${listWords(others)}. A database answers one declared name.`,
		resolution,
	};
}

/**
 * Why a database here cannot be given a declared name it does not answer
 * now, from its state alone: the server's bindings check (`putBindings`)
 * refuses each of these, so the canvas never offers one. A database still
 * being created, or whose create failed, can take a name (a deploy waits
 * for it, or readiness names it). Null when it can.
 */
export function targetRefusal(
	resource: Resource,
): { readonly reason: string; readonly short: string } | null {
	const { name, job } = resource;
	if (beingDeleted(resource))
		return { reason: `${name} is being deleted`, short: "being deleted" };
	// Recording an external database failed: nothing was recorded, so nothing is there to answer.
	if (resource.status === "failed" && job?.action === "adopt")
		return {
			reason: `${name} was never added: enter its URL again first`,
			short: "never added",
		};
	// Half deleted, as its record says: a delete that failed before changing anything (refused
	// while a deploy uses it, say) leaves the record as it was, and it takes a name as before.
	if (resource.status === "failed" && resource.during === "destroy")
		return {
			reason: `Deleting ${name} failed: delete it again, or choose another database`,
			short: "its delete failed",
		};
	return null;
}

/**
 * What to say before a name is given to a database the server accepts it
 * for but no deploy can use yet: one whose create failed. Binding to it is
 * allowed (it can be created again, and readiness then names it), but the
 * next deploy is blocked until it is, so every list that offers it says so.
 * Null when there is nothing to warn of, or when it is refused outright
 * (`targetRefusal`).
 */
export function targetWarning(
	resource: Resource,
): { readonly reason: string; readonly short: string } | null {
	if (targetRefusal(resource)) return null;
	const { job } = resource;
	if (
		(resource.status === "failed" && resource.during !== "destroy") ||
		(job?.status === "failed" &&
			job.action === "create" &&
			resource.status !== "ready")
	)
		return {
			reason: "Could not be created: binding to it blocks the next deploy",
			short: "could not be created",
		};
	return null;
}

/** How a declared name stands once it is answered by `resource`, as far as this page can tell before the server says. */
function stateFor(resource: Resource | undefined): Binding["state"] {
	if (!resource) return "missing";
	if (resource.status === "ready") return "bound";
	if (resource.status === "failed") return "failed";
	return "pending";
}

/**
 * The environment as it will be once `changes` are saved: shown at once
 * while the save runs, so a line moves when it is drawn. A database still
 * waiting to be created has no record yet, so the server calls a name it
 * answers missing; here it is being created.
 */
export function withChanges(instances: Instances, changes: Answers): Instances {
	const byName = new Map(instances.resources.map((r) => [r.name, r]));
	const bindings = instances.bindings.map((binding): Binding => {
		const next = changes[binding.declared];
		if (next !== undefined && next !== binding.resource)
			return {
				...binding,
				resource: next,
				explicit: next !== binding.declared,
				state: stateFor(byName.get(next)),
				sharedFrom: null,
				problem: null,
			};
		if (binding.state === "missing" && byName.has(binding.resource))
			return { ...binding, state: stateFor(byName.get(binding.resource)) };
		return binding;
	});
	if (
		Object.keys(changes).length === 0 &&
		bindings.every((b, i) => b === instances.bindings[i])
	)
		return instances;
	const resources = instances.resources.map((resource) => ({
		...resource,
		boundAs: bindings
			.filter((b) => b.resource === resource.name)
			.map((b) => b.declared),
	}));
	return { ...instances, bindings, resources };
}

/** The part of `answers` that `changes` would change, as it is now: what Undo restores. */
export const previousOf = (answers: Answers, changes: Answers): Answers =>
	Object.fromEntries(
		Object.keys(changes).map((declared) => [
			declared,
			answers[declared] ?? declared,
		]),
	);

/** Whether a reading of the environment shows `changes`: every name answered as they say. */
export const shows = (instances: Instances, changes: Answers) =>
	Object.entries(changes).every(
		([declared, resource]) =>
			(instances.bindings.find((b) => b.declared === declared)?.resource ??
				resource) === resource,
	);

/** "Analytics back on its own database": what Undo leaves each name answered by. */
export const sayBack = (previous: Answers) =>
	Object.entries(previous)
		.map(([declared, resource]) =>
			resource === declared
				? `${declared} back on its own database`
				: `${declared} back on ${resource}`,
		)
		.join(", ");

/** "Analytics on Archive again": what Redo leaves each name answered by. */
export const sayAgain = (changes: Answers) =>
	Object.entries(changes)
		.map(([declared, resource]) =>
			resource === declared
				? `${declared} on its own database again`
				: `${declared} on ${resource} again`,
		)
		.join(", ");
