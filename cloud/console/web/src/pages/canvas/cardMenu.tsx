import {
	beingCreated,
	deleteQueued,
	isExternal,
	phaseOf,
	type Resource,
} from "../resources/status.ts";
import type { CardData } from "./CardNode.tsx";
import type { Card } from "./graph.ts";
import {
	CloseIcon,
	LinksIcon,
	OpenIcon,
	PanelIcon,
	PlusIcon,
	ResetIcon,
	ServerIcon,
	TrashIcon,
} from "./icons.tsx";
import type { MenuItem } from "./Menu.tsx";

/** What a card's menu can ask of the canvas. */
export type CardMenuActions = {
	readonly open: (id: string, tab?: string) => void;
	/** Open a service's drawer at its runs-on form. */
	readonly editRunsOn: (id: string) => void;
	readonly retry: (resource: Resource) => void;
	/** End a job that has not started its build: cancel creating a database. */
	readonly endJob: (id: string) => void;
	readonly delete: (resource: Resource) => void;
	readonly add: (name: string) => void;
};

/**
 * A card's menu (right-click or ⋯): open it, its address, what it runs on,
 * its bindings, and for a database Retry, Delete, or, while it is still
 * being created, Cancel creation when its job can still be ended and
 * otherwise a Delete that waits for it to be created (and Keep it, while
 * that delete waits).
 */
export function cardMenuItems(
	card: Card,
	data: CardData,
	readOnly: boolean,
	actions: CardMenuActions,
): MenuItem[] {
	const { id } = card;
	const items: MenuItem[] = [
		{ key: "open", label: "Open", icon: <PanelIcon />, onSelect: () => actions.open(id) },
	];
	const url = data.view.url;
	if (url)
		items.push({
			key: "url",
			label: "Open its address",
			icon: <OpenIcon />,
			onSelect: () => window.open(url, "_blank", "noreferrer"),
		});
	if (card.kind === "service" && card.part.editable && !readOnly)
		items.push({
			key: "runs-on",
			label: "Change what it runs on",
			icon: <ServerIcon />,
			onSelect: () => actions.editRunsOn(id),
		});
	if (card.kind === "service" && data.binds)
		items.push({
			key: "databases",
			label: "Databases it uses",
			icon: <LinksIcon />,
			onSelect: () => actions.open(id, "databases"),
		});
	if (card.kind === "database" && !readOnly) items.push(...databaseItems(card.resource, actions, id));
	if (card.kind === "name" && !readOnly && card.bindings[0]?.state === "missing")
		items.push({
			key: "add",
			label: `Add database ${card.resource}`,
			icon: <PlusIcon />,
			onSelect: () => actions.add(card.resource),
		});
	return items;
}

function databaseItems(resource: Resource, actions: CardMenuActions, id: string): MenuItem[] {
	const phase = phaseOf(resource);
	const items: MenuItem[] = [
		{
			key: "bindings",
			label: "Bindings",
			icon: <LinksIcon />,
			onSelect: () => actions.open(id, "bindings"),
		},
	];
	if (phase.failed === "create")
		items.push({
			key: "retry",
			label: "Retry",
			icon: <ResetIcon />,
			onSelect: () => actions.retry(resource),
		});
	const job = resource.job;
	const next = resource.next;
	// Asked to be deleted while being created: it can be kept, while that delete has not begun.
	if (deleteQueued(resource) && next) {
		if (next.endable === "cancel")
			items.push({
				key: "keep",
				label: "Keep it",
				detail: "Cancel the delete waiting for it to be created",
				icon: <ResetIcon />,
				onSelect: () => actions.endJob(next.id),
			});
		return items;
	}
	if (beingCreated(resource) && job) {
		// Before its build starts, cancelling makes nothing; after, a delete waits for it to finish.
		if (job.endable === "cancel")
			items.push({
				key: "cancel",
				label: "Cancel creation",
				detail: "It has not started: nothing is made",
				icon: <CloseIcon />,
				tone: "danger",
				onSelect: () => actions.endJob(job.id),
			});
		else
			items.push({
				key: "delete",
				label: isExternal(resource) ? "Remove" : "Delete",
				detail: "Deleted as soon as it is created",
				icon: <TrashIcon />,
				tone: "danger",
				onSelect: () => {
					actions.open(id, "settings");
					actions.delete(resource);
				},
			});
		return items;
	}
	const unrecorded = job?.action === "adopt" && resource.status === "failed";
	if (!phase.working && !unrecorded)
		items.push({
			key: "delete",
			label: isExternal(resource) ? "Remove" : "Delete",
			icon: <TrashIcon />,
			tone: "danger",
			onSelect: () => {
				actions.open(id, "settings");
				actions.delete(resource);
			},
		});
	return items;
}
