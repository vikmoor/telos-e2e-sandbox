import { implementation } from "../../words.ts";
import { type Answers, answersOf, clashes } from "./bindings.ts";
import {
	type Card,
	type Change,
	changeOf,
	databaseId,
	ENVIRONMENT_CARD,
	type Instances,
	newlyAnswered,
	type Part,
	serviceId,
} from "./graph.ts";

/** What a runtime on AWS is given when its settings name no size. */
export const RUNTIME_DEFAULTS = { memoryMb: 512, timeoutSeconds: 30 } as const;

type Target = NonNullable<Part["target"]>;
type Binding = Instances["bindings"][number];

/** How a change waiting on the next deploy can be taken back before it: the settings put back as the live deploy had them. */
export type Revert =
	| { readonly kind: "binding"; readonly changes: Answers }
	| {
			readonly kind: "runs-on";
			readonly part: Part;
			/** What it ran on at the live deploy. */
			readonly to: NonNullable<Part["deployedTarget"]>;
	  };

/** One saved change the deployed application does not have yet, as the bar of changes lists it. */
export type PendingItem = Change & {
	readonly key: string;
	/** The card it is about, which the item links to. */
	readonly card: string;
	/** Other cards it changes too, badged with it: the other runtimes using a moved name. */
	readonly also?: readonly string[];
	readonly title: string;
	/** How to take it back, where that is well defined. */
	readonly revert: Revert | null;
	/** What Revert does, when that is not putting it back as deployed: "Analytics goes back to its own database". */
	readonly reverts?: string;
};

const regionWords = (region: string) => region || "its default region";

/**
 * What differs between where a service ran at the live deploy and where its
 * settings put it now (provider, connection, region), each in a few words.
 */
export function placementChanges(
	kind: Part["kind"],
	now: Target,
	then: Target,
): string[] {
	if (now.provider !== then.provider)
		return [`moves to ${implementation(now.provider, kind)}`];
	const said: string[] = [];
	if (now.connection !== then.connection)
		said.push(
			`connection ${then.connection || "default"} → ${now.connection || "default"}`,
		);
	if (now.region !== then.region)
		said.push(
			`region ${regionWords(then.region)} → ${regionWords(now.region)}`,
		);
	return said;
}

/** What differs in a runtime's own size (memory, timeout), on AWS, where it has one. */
export function sizingChanges(
	kind: Part["kind"],
	now: Target,
	then: Target,
): string[] {
	if (kind !== "runtime" || now.provider !== "aws") return [];
	const said: string[] = [];
	const memory = [
		then.memoryMb ?? RUNTIME_DEFAULTS.memoryMb,
		now.memoryMb ?? RUNTIME_DEFAULTS.memoryMb,
	];
	if (memory[0] !== memory[1])
		said.push(`memory ${memory[0]} → ${memory[1]} MB`);
	const timeout = [
		then.timeoutSeconds ?? RUNTIME_DEFAULTS.timeoutSeconds,
		now.timeoutSeconds ?? RUNTIME_DEFAULTS.timeoutSeconds,
	];
	if (timeout[0] !== timeout[1])
		said.push(`timeout ${timeout[0]} → ${timeout[1]} s`);
	return said;
}

/**
 * What differs between what a service ran on at the live deploy and what
 * its settings say now, each in a few words: "memory 512 → 2048 MB".
 */
export function settingChanges(
	kind: Part["kind"],
	now: Target,
	then: Target,
): string[] {
	return [
		...placementChanges(kind, now, then),
		...sizingChanges(kind, now, then),
	];
}

/** Whether what a service ran on can be written back as it was: the console can set it, and nothing about it is legacy. */
const revertible = (then: Target) =>
	!then.customCredentials &&
	(then.source === "environment" ||
		then.provider === "aws" ||
		then.provider === "neon");

/** Where the service runs follows the environment's provider, then and now: a change there is the environment's, not its own. */
const inherits = (now: Target, then: Target) =>
	now.source === "environment" && then.source === "environment";

function serviceItems(part: Part): PendingItem[] {
	const card = serviceId(part);
	const base = { key: card, card, title: part.name };
	if (!part.deployed)
		return part.known
			? [
					{
						...base,
						badge: "New",
						says: "Deployed for the first time",
						revert: null,
					},
				]
			: [];
	if (!part.known)
		return [
			{
				...base,
				badge: "Leaving",
				says: "No longer in the latest code",
				revert: null,
			},
		];
	const now = part.target;
	const then = part.deployedTarget;
	if (now && then) {
		// A move of the environment's own provider is said once, on the environment (`inheritedItem`).
		const said = [
			...(inherits(now, then) ? [] : placementChanges(part.kind, now, then)),
			...sizingChanges(part.kind, now, then),
		];
		return said.length
			? [
					{
						...base,
						badge: "Edited",
						says: said.join(", "),
						revert: revertible(then)
							? { kind: "runs-on", part, to: then }
							: null,
					},
				]
			: [];
	}
	// The live deploy's settings are not on record (it was not the console's): only a move of provider shows.
	if (now && part.deployed.provider !== now.provider)
		return [
			{
				...base,
				badge: "Edited",
				says: `moves to ${implementation(now.provider, part.kind)}`,
				revert: null,
			},
		];
	return [];
}

/**
 * The environment's own provider, connection, or region changed, which the
 * services that follow it take on the next deploy: said once, on the
 * environment, naming them. Put back in the environment's settings, not here.
 */
function inheritedItem(parts: readonly Part[]): PendingItem[] {
	const moved = parts.flatMap((part) => {
		const now = part.target;
		const then = part.deployedTarget;
		if (!part.deployed || !part.known || !now || !then || !inherits(now, then))
			return [];
		const said = placementChanges(part.kind, now, then);
		return said.length ? [{ part, said }] : [];
	});
	const [first] = moved;
	if (!first) return [];
	return [
		{
			key: `${ENVIRONMENT_CARD}:runs-on`,
			card: ENVIRONMENT_CARD,
			title: "Environment",
			badge: "Edited",
			says: `${first.said.join(", ")} (${moved.map(({ part }) => part.name).join(", ")})`,
			revert: null,
		},
	];
}

/** A declared name answered by another database than at the live deploy: said once, on the first runtime that uses it, and badged on the rest. */
function bindingItems(
	binding: Binding,
	users: readonly string[],
): PendingItem[] {
	const { declared, resource, deployed } = binding;
	if (deployed === null || deployed === resource) return [];
	const says = `${declared}: ${deployed} → ${resource}`;
	const revert: Revert = { kind: "binding", changes: { [declared]: deployed } };
	const cards = users.map((runtime) =>
		serviceId({ kind: "runtime", name: runtime }),
	);
	const [card = databaseId(resource), ...also] = cards;
	return [
		{
			key: `${card}:${declared}`,
			card,
			...(also.length ? { also } : {}),
			title: users.length ? users.join(", ") : resource,
			badge: "Edited",
			says,
			revert,
		},
	];
}

/**
 * Everything saved that the deployed application does not have yet, one
 * item per change: a service that is new, leaving, or runs on something
 * else (what, in words); a declared name answered by another database; a
 * database whose access or use changes on deploy. A database that is new
 * or leaving only because a name moved is said once, on the name's item.
 * Before the first deploy everything is new, and nothing is listed.
 */
export function pendingItems({
	cards,
	bindings,
	runtimeNames,
	deployed,
}: {
	readonly cards: readonly Card[];
	readonly bindings: readonly Binding[];
	readonly runtimeNames: ReadonlyMap<string, readonly string[]>;
	readonly deployed: boolean;
}): PendingItem[] {
	if (!deployed) return [];
	const usersOf = (declared: string) =>
		[...runtimeNames]
			.filter(([, names]) => names.includes(declared))
			.map(([runtime]) => runtime);
	const moved = bindings.filter(
		(b) => b.deployed !== null && b.deployed !== b.resource,
	);
	const items: PendingItem[] = [];
	const parts = cards.flatMap((card) =>
		card.kind === "service" ? [card.part] : [],
	);
	items.push(...inheritedItem(parts));
	for (const part of parts) items.push(...serviceItems(part));
	for (const binding of moved)
		items.push(...bindingItems(binding, usersOf(binding.declared)));
	for (const card of cards) {
		if (card.kind !== "database") continue;
		const change = changeOf(card, true, bindings);
		if (!change) continue;
		const { name } = card.resource;
		const answering = newlyAnswered(name, bindings);
		const explained =
			(change.says.startsWith("Answers") &&
				answering.length > 0 &&
				answering.every((declared) =>
					moved.some((b) => b.declared === declared),
				)) ||
			(change.badge === "Unbound" && moved.some((b) => b.deployed === name));
		if (!explained)
			items.push({
				...change,
				key: card.id,
				card: card.id,
				title: name,
				...unbinding(name, bindings),
			});
	}
	return items;
}

/**
 * How to take back a database newly answering names nothing deployed had
 * bound (a line just drawn before the first deploy of its runtime): each
 * name goes back to the database of its own name, when every name it
 * answers newly was bound to it here and that clashes with nothing.
 */
function unbinding(
	resource: string,
	bindings: readonly Binding[],
): Pick<PendingItem, "revert" | "reverts"> {
	const newly = bindings.filter(
		(b) => b.resource === resource && b.deployed !== resource,
	);
	if (
		!newly.length ||
		newly.some((b) => b.deployed !== null || b.declared === resource)
	)
		return { revert: null };
	const changes: Answers = Object.fromEntries(
		newly.map((b) => [b.declared, b.declared]),
	);
	if (clashes({ ...answersOf(bindings), ...changes })) return { revert: null };
	const names = newly.map((b) => b.declared);
	return {
		revert: { kind: "binding", changes },
		reverts: `${names.join(", ")} ${names.length > 1 ? "go" : "goes"} back to ${names.length > 1 ? "their" : "its"} own database`,
	};
}

const RANK = { New: 0, Leaving: 1, Unbound: 2, Edited: 3 } as const;

/** What a card's badge says: its items together, the strongest word first (New, then Leaving, Unbound, Edited). */
export function cardChange(items: readonly PendingItem[]): Change | null {
	if (!items.length) return null;
	const [strongest] = [...items].sort((a, b) => RANK[a.badge] - RANK[b.badge]);
	if (!strongest) return null;
	return {
		badge: strongest.badge,
		says: items.map((item) => item.says).join("; "),
	};
}

/** A change in a couple of words, for a toast listing several: "application memory", "worker → Archive". */
export function changeWords(item: PendingItem): string {
	const how = item.revert;
	if (how?.kind === "runs-on") {
		const aspects = item.says
			.split(", ")
			.map((said) =>
				said.startsWith("moves to") ? "provider" : (said.split(" ")[0] ?? said),
			);
		return `${item.title} ${[...new Set(aspects)].join(" and ")}`;
	}
	const to = /→ (.+)$/u.exec(item.says)?.[1];
	return item.title.includes(" → ") || !to || item.card.startsWith("database:")
		? item.title
		: `${item.title} → ${to}`;
}

/** What Discard all says it did, in two short lines at most: "Discarded 2 changes on application". */
export function discardWords(items: readonly PendingItem[]): string {
	const count = `${items.length} change${items.length === 1 ? "" : "s"}`;
	const titles = new Set(items.map((item) => item.title));
	const [only] = titles;
	if (titles.size === 1 && only) return `Discarded ${count} on ${only}.`;
	const words = [...new Set(items.map(changeWords))];
	const shown: string[] = [];
	for (const said of words) {
		if (shown.length >= 2 && [...shown, said].join(", ").length > 44) break;
		shown.push(said);
	}
	return `Discarded ${count}: ${shown.join(", ")}${shown.length < words.length ? ", …" : "."}`;
}
