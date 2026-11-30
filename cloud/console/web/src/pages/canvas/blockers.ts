import type { registry } from "~telos/browser";
import { listWords } from "./bindings.ts";

/** One thing between an environment and a deploy, as readiness says it: its kind, what it is about, and whether a deploy waits for it. */
export type Issue = Awaited<
	ReturnType<typeof registry.getRequirements>
>["issues"][number];

/** One readiness issue in the few words a header has room for, from what it is about rather than its prose. */
export function issueWords(issue: Issue): string {
	const what = issue.subject ?? "";
	const bound = issue.declared ? `${issue.declared} → ${what}, which` : what;
	switch (issue.kind) {
		case "missing":
			return issue.declared
				? `${issue.declared} → ${what}, which does not exist`
				: `No database answers ${what}`;
		case "creating":
			return issue.waits
				? `${bound} is still being created`
				: `${bound} is not ready yet`;
		case "create-failed":
			return `${bound} could not be created`;
		case "deleting":
			return `${bound} is being deleted`;
		case "delete-failed":
			return `${bound} could not be deleted`;
		case "foreign":
			return `${what} belongs to another environment`;
		case "secret":
			return `Secret ${what} is not set`;
		case "connection":
			return `Connection ${what} is missing`;
		case "configuration":
			return "Its settings need attention";
	}
}

/** What stops a deploy now: the issues a deploy would not wait for. */
export const blocking = (issues: readonly Issue[]) =>
	issues.filter((issue) => !issue.waits);

/** What blocks deploying, said once: the first issue, and how many more. */
export function blockerWords(issues: readonly Issue[]): string | null {
	const stopping = blocking(issues);
	const [first] = stopping;
	if (!first) return null;
	return stopping.length > 1
		? `${issueWords(first)} (and ${stopping.length - 1} more)`
		: issueWords(first);
}

/** One piece of resource work a deploy asked for now would wait for (`heldBy` on the server). */
export type Held = Awaited<
	ReturnType<typeof registry.getRequirements>
>["waitsFor"][number];

/**
 * When nothing blocks a deploy but it would wait: when it would start,
 * naming everything it would wait for by the worker's own rule (`held`,
 * every piece of the project's resource work holding its deploys, here or
 * in another environment, which `stage` names), or, without that, the
 * databases readiness says it waits for. "Starts when Analytics and Orders
 * are ready", "Starts when Ledger in staging is ready", "…, Orders and 2
 * more…". Work that is not making a database to keep (a delete, or a
 * create with a delete queued behind it) is waited for as work that ends:
 * "Starts when work on Temp ends". The one formatter for the header, the
 * bar, and a queued deploy's corner.
 */
export function waitWords(
	issues: readonly Issue[],
	held: readonly Held[] = [],
	stage?: string,
): string | null {
	if (blocking(issues).length) return null;
	const work: readonly Held[] = held.length
		? held
		: issues.flatMap((issue) =>
				issue.waits && issue.subject
					? [
							{
								name: issue.subject,
								action: "create" as const,
								stage: stage ?? "",
							},
						]
					: [],
			);
	if (!work.length) return null;
	const kept = (w: Held) =>
		(w.action === "create" || w.action === "adopt") && !w.removed;
	// Here first, then each other environment's, in the order the worker has them; each once.
	const here = (w: Held) => !stage || !w.stage || w.stage === stage;
	const ordered = [
		...work.filter(here),
		...work.filter((w) => !here(w)),
	].filter(
		(w, i, all) =>
			all.findIndex((o) => o.name === w.name && o.stage === w.stage) === i,
	);
	// At most three names said; the rest counted, with the databases made first.
	const sorted = [...ordered.filter(kept), ...ordered.filter((w) => !kept(w))];
	const shown = sorted.length > 3 ? sorted.slice(0, 2) : sorted;
	const more = sorted.length - shown.length;
	/**
	 * "Analytics and Orders", "Ledger and Here in staging", "Analytics, Ledger and Analytics in
	 * dev", "A, B and 2 more": grouped by where they are, the last of another environment's group
	 * saying where, and the whole said as one list.
	 */
	const named = (list: readonly Held[], extra = 0) => {
		const stages = [...new Set(list.map((w) => (here(w) ? "" : w.stage)))];
		const items = stages.flatMap((where) => {
			const names = list
				.filter((w) => (here(w) ? "" : w.stage) === where)
				.map((w) => w.name);
			return where
				? [...names.slice(0, -1), `${names.at(-1)} in ${where}`]
				: names;
		});
		return extra ? `${items.join(", ")} and ${extra} more` : listWords(items);
	};
	const made = shown.filter(kept);
	const ending = shown.filter((w) => !kept(w));
	const parts = [
		...(made.length
			? [
					`${named(made, ending.length ? 0 : more)} ${made.length === 1 && !(more && !ending.length) ? "is" : "are"} ready`,
				]
			: []),
		...(ending.length ? [`work on ${named(ending, more)} ends`] : []),
	];
	return `Starts when ${parts.join(" and ")}`;
}

/** Where the canvas takes a person to fix an issue: a card, Add, or a page. */
export type Fix =
	| { readonly kind: "card"; readonly card: string; readonly label: string }
	| { readonly kind: "add"; readonly name: string; readonly label: string }
	| {
			readonly kind: "page";
			readonly tab: "secrets" | "settings";
			readonly label: string;
	  }
	| { readonly kind: "readiness"; readonly label: string };

/**
 * The way to the first blocking issue, as the canvas offers it beside a
 * blocked Deploy: the database's card, Add for a name nothing answers, or
 * the page where a secret or setting is set. `cards` are the ids on the
 * canvas.
 */
export function fixOf(
	issues: readonly Issue[],
	cards: ReadonlySet<string>,
): Fix | null {
	const [first] = blocking(issues);
	if (!first) return null;
	const subject = first.subject ?? "";
	switch (first.kind) {
		case "missing":
			if (!first.declared)
				return { kind: "add", name: subject, label: `Add ${subject}` };
			return cards.has(`name:${subject}`)
				? { kind: "card", card: `name:${subject}`, label: `Open ${subject}` }
				: { kind: "readiness", label: "Readiness" };
		case "creating":
		case "create-failed":
		case "deleting":
		case "delete-failed":
		case "foreign":
			return cards.has(`database:${subject}`)
				? {
						kind: "card",
						card: `database:${subject}`,
						label: `Open ${subject}`,
					}
				: { kind: "readiness", label: "Readiness" };
		case "secret":
			return { kind: "page", tab: "secrets", label: "Set it" };
		case "connection":
			return { kind: "page", tab: "settings", label: "Settings" };
		case "configuration":
			return { kind: "readiness", label: "Readiness" };
	}
}

/**
 * Where what blocks Deploy is on the canvas, for the header's and the bar's words about it: the
 * card it is about when there is one (a name nothing answers has its dashed card), otherwise the
 * way to it that `fixOf` gives. Opening a card pans the view to it.
 */
export function placeOf(
	issues: readonly Issue[],
	cards: ReadonlySet<string>,
): Fix | null {
	const fix = fixOf(issues, cards);
	if (fix?.kind !== "add") return fix;
	const card = `name:${fix.name}`;
	return cards.has(card)
		? { kind: "card", card, label: `Open ${fix.name}` }
		: fix;
}
