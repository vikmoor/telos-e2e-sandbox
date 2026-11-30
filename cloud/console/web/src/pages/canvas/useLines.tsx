import { useCallback } from "react";
import {
	type Answers,
	bindRefusal,
	listWords,
	targetRefusal,
} from "./bindings.ts";
import type { DropState } from "./CardNode.tsx";
import type { Card } from "./graph.ts";
import { CloseIcon, LinksIcon } from "./icons.tsx";
import type { MenuItem } from "./Menu.tsx";
import { sayChanges } from "./useBindingEdits.ts";

type At = { readonly x: number; readonly y: number };

/**
 * What drawing a line from a runtime to a database does: which databases may
 * take it (and why the others will not), the binding it makes when let go,
 * a choice when more than one name could be meant, and when let go over a
 * database that refuses it, what would work instead.
 */
export function useLines({
	cards,
	runtimeNames,
	answers,
	locked,
	apply,
	showMenu,
}: {
	readonly cards: ReadonlyMap<string, Card>;
	readonly runtimeNames: ReadonlyMap<string, readonly string[]>;
	readonly answers: Answers;
	/** Nothing may change bindings now: a preview, or a change on its way. */
	readonly locked: boolean;
	readonly apply: (changes: Answers, said?: string) => Promise<boolean>;
	readonly showMenu: (menu: {
		readonly label: string;
		readonly at: At;
		readonly items: readonly MenuItem[];
		/** The cards it is about: it closes when one goes. */
		readonly cards: readonly string[];
	}) => void;
}) {
	/** The names a runtime could have answered by a database it is dragged to, and whether any may be. */
	const dropCandidates = useCallback(
		(source: string, target: string) => {
			const from = cards.get(source);
			const to = cards.get(target);
			if (to?.kind !== "database") return null;
			if (from?.kind !== "service" || from.part.kind !== "runtime")
				return { from: null, to: to.resource.name, names: [], allowed: [], refusal: null };
			const names = (runtimeNames.get(from.part.name) ?? []).filter(
				(name) => answers[name] !== to.resource.name,
			);
			// A database in a state the server refuses new names for (being deleted, say) takes none.
			const refusal = targetRefusal(to.resource);
			return {
				from: from.part.name,
				to: to.resource.name,
				names,
				allowed: refusal
					? []
					: names.filter((name) => !bindRefusal(answers, name, to.resource.name)),
				refusal,
			};
		},
		[cards, runtimeNames, answers],
	);
	const drop = useCallback(
		(source: string, target: string): DropState | null => {
			const candidates = dropCandidates(source, target);
			if (!candidates) return null;
			if (locked) return { ok: false, reason: "Wait for the change being saved" };
			const { from, to, names, allowed, refusal } = candidates;
			if (allowed.length) return { ok: true };
			if (!from) return { ok: false, reason: "Lines start at a runtime" };
			if (refusal && names.length) return { ok: false, reason: refusal.reason };
			if (!names.length)
				return {
					ok: false,
					reason: (runtimeNames.get(from) ?? []).length
						? `${from} already uses ${to}`
						: `${from} declares no database`,
				};
			const [first = ""] = names;
			return { ok: false, reason: bindRefusal(answers, first, to)?.reason ?? "" };
		},
		[dropCandidates, locked, runtimeNames, answers],
	);
	const connect = (source: string, target: string, at: { x: number; y: number }) => {
		const candidates = dropCandidates(source, target);
		if (!candidates?.allowed.length) return;
		const { to, allowed } = candidates;
		const answer = (name: string) => void apply({ [name]: to });
		if (allowed.length === 1 && allowed[0]) answer(allowed[0]);
		else
			showMenu({
				label: `Which name should ${to} answer?`,
				at,
				cards: [source, target],
				items: allowed.map((name) => ({
					key: name,
					label: `Answer ${name}`,
					icon: <LinksIcon />,
					onSelect: () => answer(name),
				})),
			});
	};
	// A line let go over a database that would then answer two names: offer to move the other name
	// away when that works. Why it was refused was said on the card as the line reached it; an
	// expected refusal is not an error, so nothing more is said when there is nothing to offer.
	const refused = (source: string, target: string, at: { x: number; y: number }) => {
		const candidates = dropCandidates(source, target);
		if (!candidates || candidates.allowed.length || !candidates.names.length || candidates.refusal)
			return;
		const { to, names } = candidates;
		const options = names.flatMap((name) => {
			const refusal = bindRefusal(answers, name, to);
			return refusal?.resolution ? [{ name, refusal, change: refusal.resolution }] : [];
		});
		if (!options.length) return;
		showMenu({
			label: `${to} already answers ${listWords(options[0]?.refusal.others ?? [])}`,
			at,
			cards: [source, target],
			items: [
				...options.map(({ name, refusal, change }) => ({
					key: name,
					label: `Answer ${name} instead: ${listWords(refusal.others)} ${refusal.others.length > 1 ? "go" : "goes"} back to ${refusal.others.length > 1 ? "their" : "its"} own database`,
					icon: <LinksIcon />,
					onSelect: () => void apply(change, sayChanges(change)),
				})),
				{ key: "cancel", label: "Leave it as it is", icon: <CloseIcon />, onSelect: () => undefined },
			],
		});
	};
	return { drop, connect, refused };
}
