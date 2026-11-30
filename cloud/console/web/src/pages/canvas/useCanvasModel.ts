import { useCallback, useMemo } from "react";
import { answersOf } from "./bindings.ts";
import type { CardData } from "./CardNode.tsx";
import type { DeployProgress } from "./deployWords.ts";
import {
	type CatalogShape,
	type Change,
	canvasGraph,
	cardView,
	changeOf,
	type Instances,
	type Inventory,
	type Link,
	namesByRuntime,
} from "./graph.ts";
import { cardChange, pendingItems } from "./pending.ts";

type Check = {
	readonly name: string;
	readonly kind: string;
	readonly ok: boolean;
};

/**
 * What the canvas draws from what it read: its cards and lines, which
 * runtime uses which declared name, what waits on the next deploy, each
 * card's face, and each line's state.
 */
export function useCanvasModel({
	project,
	environment,
	application,
	view,
	catalog,
	checks,
	selected,
	readOnly,
	saving,
	progress = null,
}: {
	readonly project: string;
	readonly environment: string;
	readonly application: Inventory | null;
	/** The environment as it will be once the binding change on its way is saved. */
	readonly view: Instances | null;
	readonly catalog: CatalogShape | null;
	readonly checks: readonly Check[];
	/** The open card. */
	readonly selected: string | undefined;
	readonly readOnly: boolean;
	/** The declared names whose lines are being saved. */
	readonly saving: ReadonlySet<string>;
	/** A deploy on its way, or the last one failed. */
	readonly progress?: DeployProgress | null;
}) {
	const graph = useMemo(
		() =>
			view
				? canvasGraph({
						inventory: application ?? { services: [] },
						instances: view,
						catalog,
					})
				: { cards: [], links: [] },
		[application, view, catalog],
	);
	const runtimeNames = useMemo(
		() =>
			namesByRuntime(
				(application?.services ?? [])
					.filter((p) => p.kind === "runtime")
					.map((p) => p.name),
				view ? view.bindings.map((b) => b.declared) : [],
				catalog,
			),
		[application, view, catalog],
	);
	const answers = useMemo(() => answersOf(view?.bindings ?? []), [view]);
	// A project with no application declares nothing: its databases need not say they answer nothing.
	const declares =
		(view?.bindings.length ?? 0) > 0 || (application?.services.length ?? 0) > 0;
	const deployed = !!application?.deployedAt;
	const pending = useMemo(
		() =>
			pendingItems({
				cards: graph.cards,
				bindings: view?.bindings ?? [],
				runtimeNames,
				deployed,
			}),
		[graph, view, runtimeNames, deployed],
	);
	// What waits on a deploy, card by card, in words: what a deploy carried is told by comparing it.
	const changes = useMemo(() => {
		const all = new Map<string, Change>();
		for (const card of graph.cards) {
			const change =
				card.kind === "service"
					? cardChange(
							pending.filter(
								(item) => item.card === card.id || item.also?.includes(card.id),
							),
						)
					: changeOf(card, deployed, view?.bindings ?? []);
			if (change) all.set(card.id, change);
		}
		return all;
	}, [graph, pending, deployed, view]);
	// What the deploy shown carried: the changes waiting when this page first saw it (queued here, or
	// seen on its way, or already failed when the page opened). A change made after it is not its.
	const carried =
		progress && application && view
			? carriedBy(`${project}/${environment}/${progress.attempt}`, changes)
			: null;
	const cardData = useMemo(() => {
		const data = new Map<string, CardData>();
		for (const card of graph.cards) {
			const check =
				card.kind === "service"
					? checks.find(
							(c) => c.name === card.part.name && c.kind === card.part.kind,
						)
					: undefined;
			const face = cardView(card, check, { project, environment });
			const uses =
				card.kind === "service" && card.part.kind === "runtime"
					? (runtimeNames.get(card.part.name) ?? [])
					: [];
			const change = changes.get(card.id) ?? null;
			data.set(card.id, {
				card,
				view: face,
				change,
				// A deploy on its way changes the application's parts, and the databases whose use it
				// changes: each says how far it got, the deploy's as a whole, never one card's own. One that
				// failed changed nothing live: a card keeps its own status, and only one whose change that
				// deploy carried (the same change, waiting still) notes the failure, quietly (the corner says
				// it plainly); a change made since shows as waiting on the next deploy. A database with
				// work of its own in flight (being created, which a queued deploy may be waiting for) keeps
				// saying so until the deploy actually runs; the corner says what the deploy waits for.
				progress:
					progress &&
					(progress.stage === "failed"
						? change !== null && carried?.get(card.id) === wordsOf(change)
						: card.kind === "service" ||
							(card.kind === "database" &&
								change &&
								!(progress.stage === "queued" && face.working)))
						? progress
						: null,
				selected: selected === card.id,
				footer:
					card.kind === "database"
						? face.answers.length
							? `Answers ${face.answers.join(", ")}`
							: declares
								? "Answers no declared name"
								: null
						: card.kind === "name"
							? `Declared as ${face.answers.join(", ")}`
							: uses.length
								? `Uses ${uses.join(", ")}`
								: null,
				binds: !readOnly && uses.length > 0,
				bindable: !readOnly && card.kind === "database",
			});
		}
		return data;
	}, [
		project,
		environment,
		graph,
		checks,
		runtimeNames,
		changes,
		carried,
		selected,
		readOnly,
		declares,
		progress,
	]);
	const cardsById = useMemo(
		() => new Map(graph.cards.map((card) => [card.id, card])),
		[graph],
	);
	// A line is live only when the live deploy has that runtime using that database for that
	// name; any other waits on the next deploy, and is drawn so.
	const linkState = useCallback(
		(link: Link) => {
			const target = cardsById.get(link.target);
			const source = cardsById.get(link.source);
			const binding = view?.bindings.find((b) => b.declared === link.declared);
			const live =
				source?.kind === "service" &&
				source.part.deployed !== null &&
				binding !== undefined &&
				binding.deployed === binding.resource;
			return {
				missing:
					target?.kind === "name" && target.bindings[0]?.state === "missing",
				pending: !live,
				saving: saving.has(link.declared),
			};
		},
		[cardsById, view, saving],
	);
	return {
		graph,
		runtimeNames,
		answers,
		declares,
		deployed,
		pending,
		cardData,
		cardsById,
		linkState,
	};
}

const wordsOf = (change: Change) => `${change.badge}: ${change.says}`;

/** Per deploy attempt (project/environment/attempt), each card's change as it waited when the page first saw the attempt. */
const seen = new Map<string, ReadonlyMap<string, string>>();
function carriedBy(
	key: string,
	changes: ReadonlyMap<string, Change>,
): ReadonlyMap<string, string> {
	let carried = seen.get(key);
	if (!carried) {
		carried = new Map(
			[...changes].map(([id, change]) => [id, wordsOf(change)]),
		);
		seen.set(key, carried);
	}
	return carried;
}
