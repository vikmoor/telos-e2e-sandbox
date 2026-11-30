import type { registry } from "~telos/browser";
import { implementation, KIND_WORD, runsOn } from "../../words.ts";
import { anyRegionName, shortRegionName } from "../accountRegions.ts";
import {
	BINDING_STATE,
	type Binding,
	isExternal,
	phaseOf,
	type Resource,
	type Tone,
} from "../resources/status.ts";
import { type JobWait, jobWaitWords } from "./deployWords.ts";

export type Inventory = Awaited<
	ReturnType<typeof registry.environmentApplication>
>;
export type Part = Inventory["services"][number];
export type Instances = Awaited<
	ReturnType<typeof registry.environmentInstances>
>;

/** What a recorded catalog says about which runtime hosts which modules, and which databases each module declares. */
export type CatalogShape = {
	readonly modules: readonly {
		readonly name: string;
		readonly databases: readonly string[];
	}[];
	readonly layout?: {
		readonly runtimes: readonly {
			readonly name: string;
			readonly modules: readonly string[];
		}[];
	};
};

/**
 * One card on the canvas: a service of the application, a database resource
 * of this environment (or preview), or a declared name that no database
 * here answers (missing, or a preview's still to be copied or shared from
 * its base).
 */
export type Card =
	| { readonly kind: "service"; readonly id: string; readonly part: Part }
	| {
			readonly kind: "database";
			readonly id: string;
			readonly resource: Resource;
	  }
	| {
			readonly kind: "name";
			readonly id: string;
			/** The resource name the bindings ask for. */
			readonly resource: string;
			readonly bindings: readonly Binding[];
	  };

/** A binding drawn as a line: a runtime whose modules declare `declared`, to the card that answers it. */
export type Link = {
	readonly id: string;
	readonly source: string;
	readonly target: string;
	readonly declared: string;
	/** Bound to a resource of another name, so the line says which name it answers. */
	readonly explicit: boolean;
};

export const serviceId = (part: Pick<Part, "kind" | "name">) =>
	`${part.kind}:${part.name}`;
export const databaseId = (name: string) => `database:${name}`;
export const nameId = (resource: string) => `name:${resource}`;
/** The card that shows what the environment as a whole is doing: its release and readiness. */
export const ENVIRONMENT_CARD = "environment";

/**
 * The declared database names each runtime uses: those its modules declare,
 * by the catalog's layout. Without a layout (or when no runtime claims a
 * name) every runtime is taken to use it, which is right for the default
 * single runtime.
 */
export function namesByRuntime(
	runtimes: readonly string[],
	declared: readonly string[],
	catalog: CatalogShape | null,
): ReadonlyMap<string, readonly string[]> {
	const claimed = new Map<string, string[]>(runtimes.map((r) => [r, []]));
	for (const name of declared) {
		const users = runtimes.filter((runtime) => {
			const modules =
				catalog?.layout?.runtimes.find((r) => r.name === runtime)?.modules ??
				[];
			return catalog?.modules.some(
				(module) =>
					modules.includes(module.name) && module.databases.includes(name),
			);
		});
		for (const runtime of users.length ? users : runtimes)
			claimed.get(runtime)?.push(name);
	}
	return claimed;
}

/** Everything on the canvas and the lines between it. */
export function canvasGraph({
	inventory,
	instances,
	catalog,
}: {
	readonly inventory: Pick<Inventory, "services">;
	readonly instances: Pick<Instances, "resources" | "bindings">;
	readonly catalog: CatalogShape | null;
}): { readonly cards: readonly Card[]; readonly links: readonly Link[] } {
	const services: Card[] = [...inventory.services]
		// Web apps first: they are what people open, and they sit above the runtimes they call.
		.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "webApp" ? -1 : 1))
		.map((part) => ({ kind: "service", id: serviceId(part), part }));
	const databases: Card[] = instances.resources.map((resource) => ({
		kind: "database",
		id: databaseId(resource.name),
		resource,
	}));
	const here = new Set(instances.resources.map((r) => r.name));
	const unanswered = new Map<string, Binding[]>();
	for (const binding of instances.bindings)
		if (!here.has(binding.resource))
			unanswered.set(binding.resource, [
				...(unanswered.get(binding.resource) ?? []),
				binding,
			]);
	const names: Card[] = [...unanswered].map(([resource, bindings]) => ({
		kind: "name",
		id: nameId(resource),
		resource,
		bindings,
	}));
	const runtimes = inventory.services
		.filter((part) => part.kind === "runtime")
		.map((part) => part.name);
	const users = namesByRuntime(
		runtimes,
		instances.bindings.map((b) => b.declared),
		catalog,
	);
	const links: Link[] = instances.bindings.flatMap((binding) => {
		const target = here.has(binding.resource)
			? databaseId(binding.resource)
			: nameId(binding.resource);
		return runtimes
			.filter((runtime) => users.get(runtime)?.includes(binding.declared))
			.map((runtime) => {
				const source = serviceId({ kind: "runtime", name: runtime });
				return {
					id: `${source}->${binding.declared}`,
					source,
					target,
					declared: binding.declared,
					explicit: binding.declared !== binding.resource,
				};
			});
	});
	return { cards: [...services, ...databases, ...names], links };
}

/** A change saved in settings or made to a resource that the deployed application does not have yet. */
export type Change = {
	readonly badge: "New" | "Edited" | "Leaving" | "Unbound";
	readonly says: string;
	/** What it says is also a warning: it blocks the next deploy. */
	readonly warning?: boolean;
};

/**
 * The declared names `resource` answers from the next deploy that it did
 * not answer at the live one: newly bound to it, or newly declared.
 */
export function newlyAnswered(
	resource: string,
	bindings: readonly Pick<
		Instances["bindings"][number],
		"declared" | "resource" | "deployed"
	>[],
): string[] {
	return bindings
		.filter((b) => b.resource === resource && b.deployed !== resource)
		.map((b) => b.declared);
}

/**
 * What about a database waits on the next deploy, if anything. Only an
 * environment (or preview) with a live deploy has anything waiting: before
 * the first deploy everything is new. A database answering a name it did
 * not answer at the live deploy says so: New when nothing deployed uses it
 * yet, Edited when something does. A service's, and a name's, are worked
 * out with the rest of what is pending (`pendingItems`).
 */
export function changeOf(
	card: Card,
	deployed: boolean,
	bindings: readonly Pick<
		Instances["bindings"][number],
		"declared" | "resource" | "deployed"
	>[] = [],
): Change | null {
	if (!deployed) return null;
	switch (card.kind) {
		case "service":
			return null;
		case "database": {
			const { resource } = card;
			if (resource.deployedAccess === "earlier")
				return {
					badge: "Edited",
					says: `New ${isExternal(resource) ? "URL" : "access"} given on deploy`,
				};
			// A failed one answering its own name waits on being fixed, not on a deploy; one a name was
			// bound to on purpose is a change like any other, said with what it means for the deploy.
			const failed = phaseOf(resource).failed !== null;
			const newly = newlyAnswered(resource.name, bindings);
			const answering = bindings.length ? newly : resource.boundAs;
			const chosen = answering.some((declared) => declared !== resource.name);
			if (
				answering.length > 0 &&
				(!failed || chosen) &&
				(!resource.inUse || bindings.length)
			)
				return {
					badge: resource.inUse ? "Edited" : "New",
					says: failed
						? `Answers ${answering.join(", ")} from the next deploy, but could not be created: this blocks Deploy`
						: `Answers ${answering.join(", ")} from the next deploy`,
					...(failed ? { warning: true } : {}),
				};
			// Only its use ends: the database itself stays.
			if (resource.boundAs.length === 0 && resource.inUse)
				return {
					badge: "Unbound",
					says: "Unbound, still used until the next deploy",
				};
			return null;
		}
		case "name":
			return null;
	}
}

/** How a card reads: its name, what it is, where it runs, and how it stands. */
export type CardView = {
	readonly title: string;
	readonly kind: string;
	/** The provider whose mark it shows. */
	readonly icon: string;
	/** Where it runs, or what answers it, in as few words as fit a card. */
	readonly detail: string;
	/** The same in full, where the card's words are shortened. */
	readonly detailTitle?: string | null;
	readonly url: string | null;
	readonly status: { readonly tone: Tone; readonly label: string };
	/** Work is in flight on it. */
	readonly working: boolean;
	/** Why it failed, when it did. */
	readonly error: string | null;
	/** Declared names it answers, for a database. */
	readonly answers: readonly string[];
	/** Why the work queued on it has not started, for a database whose job waits. */
	readonly wait: JobWait | null;
};

/** What "Waiting to be …" says each job does. */
const WAITING_TO: Record<string, string> = {
	create: "created",
	adopt: "added",
	replace: "changed",
	destroy: "deleted",
	forget: "removed",
};

/** Why the job queued on a database has not started, when one is queued and the server said why. */
export function waitOf(
	resource: Resource,
	where: { readonly project: string; readonly environment: string },
): JobWait | null {
	const job = resource.job;
	if (job?.status !== "queued") return null;
	return jobWaitWords(job.waitingFor, {
		...where,
		name: resource.name,
		action: WAITING_TO[job.action] ?? "changed",
	});
}

export function cardView(
	card: Card,
	check: { readonly ok: boolean } | undefined,
	where: { readonly project: string; readonly environment: string } = {
		project: "",
		environment: "",
	},
): CardView {
	switch (card.kind) {
		case "service": {
			const { part } = card;
			const provider = part.deployed?.provider ?? part.target?.provider ?? "";
			return {
				title: part.name,
				kind: KIND_WORD[part.kind],
				icon: provider,
				detail: provider
					? implementation(provider, part.kind)
					: "Not configured",
				url: part.deployed?.url ?? null,
				status: !part.deployed
					? { tone: "accent", label: "Not deployed" }
					: check
						? check.ok
							? { tone: "ok", label: "Healthy" }
							: { tone: "bad", label: "Check failed" }
						: { tone: undefined, label: "Deployed" },
				working: false,
				error: null,
				answers: [],
				wait: null,
			};
		}
		case "database": {
			const { resource } = card;
			const phase = phaseOf(resource);
			return {
				title: resource.name,
				kind: KIND_WORD.database,
				icon: resource.provider,
				detail: isExternal(resource)
					? (resource.details.host ?? runsOn(resource.provider))
					: [
							implementation(resource.provider, "database"),
							// The place alone fits the card ("Ohio"); its title has the whole name.
							resource.region && shortRegionName(resource.region),
						]
							.filter(Boolean)
							.join(" · "),
				detailTitle: isExternal(resource)
					? null
					: [
							implementation(resource.provider, "database"),
							resource.region && anyRegionName(resource.region),
						]
							.filter(Boolean)
							.join(" · "),
				url: null,
				status: { tone: phase.tone, label: phase.label },
				working: phase.working,
				error: phase.failed ? (phase.error ?? "No reason was recorded.") : null,
				answers: resource.boundAs,
				wait: waitOf(resource, where),
			};
		}
		case "name": {
			const [first] = card.bindings;
			const state = first ? BINDING_STATE[first.state] : null;
			return {
				title: card.resource,
				kind: KIND_WORD.database,
				icon: "",
				detail:
					first?.state === "shared" && first.sharedFrom
						? `${first.sharedFrom}'s database`
						: "No database here yet",
				url: null,
				status:
					first?.state === "shared" && first.sharedFrom
						? { tone: "ok", label: `Shares ${first.sharedFrom}'s` }
						: (state ?? { tone: "warn", label: "No database" }),
				working: false,
				error: first?.problem ?? null,
				answers: card.bindings.map((b) => b.declared),
				wait: null,
			};
		}
	}
}
