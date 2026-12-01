import { type ProviderSpec, readPlacement } from "./placement.ts";
import { packageForks } from "./providers.ts";
import type { OperationClaim } from "./resource-claims.ts";
import {
	type EnvironmentTarget,
	sameTarget,
	type Target,
	targetLabel,
	targetStage,
} from "./targets.ts";

/**
 * A resource is infrastructure a project owns apart from any commit (a
 * database today), in its own Pulumi stack, outliving the deploys that use
 * it. Code declares what it needs by name; a binding says which resource
 * answers each name in an environment. A resource has one instance per
 * environment it exists in, and a preview may hold its own copies. The
 * workspace keeps one record per instance, under its owner's stage.
 */

/** The kinds that are resources: they exist without application code. Runtimes and web apps are services, the application itself. */
export const RESOURCE_KINDS = ["database", "bucket", "cache"] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

export function isResourceKind(value: string): value is ResourceKind {
	return (RESOURCE_KINDS as readonly string[]).includes(value);
}

/**
 * The provider name of an external database: one Telos did not create,
 * known only by its access URL. Telos never creates, forks, or deletes it.
 */
export const EXTERNAL_PROVIDER = "external";

/**
 * Where an instance stands. A failed provision is retried as a create (the
 * instance may never have existed); a failed removal is retried as a
 * removal (the instance and its data probably still exist). Neither answers
 * a binding. A failed provision over a ready instance keeps the generation
 * it was last committed with but still answers no binding: the provision
 * may have changed the instance, so that access is not known to reach it.
 *
 * A ready instance names the generation of the sealed access it is
 * committed with. An instance in flight names the operation doing it
 * (`claim`); only that operation writes the record until it finishes.
 */
export type ResourceState =
	| { readonly status: "ready"; readonly generation: string }
	| { readonly status: "provisioning"; readonly claim: OperationClaim }
	| { readonly status: "destroying"; readonly claim: OperationClaim }
	| {
			readonly status: "failed";
			readonly during: FailedWork;
			/** Why, in the provider's words. */
			readonly error: string;
	  };

/** Whether `record` is a failed provision of an instance that was ready before (see `ResourceState`). */
export function provisionFailedAfterReady(record: {
	readonly status: ResourceStatus;
	readonly during?: FailedWork;
	readonly generation?: string;
}): boolean {
	return (
		record.status === "failed" &&
		record.during === "provision" &&
		record.generation !== undefined
	);
}

/** What a failed instance was doing. */
export type FailedWork = "provision" | "destroy";

export type ResourceStatus = ResourceState["status"];

/** Whether a failure leaves the instance to be created again (provision) or removed again (destroy): a failed removal probably still exists and is only removed again. */
export function retries(state: ResourceState): {
	readonly create: boolean;
	readonly remove: boolean;
} {
	if (state.status !== "failed") return { create: false, remove: false };
	return {
		create: state.during === "provision",
		remove: state.during === "destroy",
	};
}

/**
 * An instance with a new state, and nothing of its old one: a failure's
 * `during` and `error`, and work's `claim`, go when it leaves that state.
 */
export function inState(
	instance: ManagedInstance,
	state: ResourceState,
): ManagedInstance {
	const {
		status: _status,
		during: _during,
		error: _error,
		claim: _claim,
		...kept
	} = instance as ManagedInstance & {
		readonly during?: unknown;
		readonly error?: unknown;
		readonly claim?: unknown;
	};
	return { ...kept, ...state };
}

/** The state of an instance alone, without its other fields. */
export function stateOf(instance: ResourceState): ResourceState {
	switch (instance.status) {
		case "failed":
			return {
				status: "failed",
				during: instance.during,
				error: instance.error,
			};
		case "provisioning":
		case "destroying":
			return { status: instance.status, claim: instance.claim };
		default:
			return { status: instance.status, generation: instance.generation };
	}
}

/** What every instance record holds. */
type RecordFields = {
	readonly kind: ResourceKind;
	/** The resource's name in the project, such as `Shop`. Unique per kind. */
	readonly name: string;
	/** Where it lives: one provider with its options, as an environment names its own. */
	readonly provider: ProviderSpec;
	readonly createdAt: string;
	readonly updatedAt: string;
	/** Non-secret provider details worth showing and needed to fork it: ids, regions. */
	readonly details?: Readonly<Record<string, string>>;
	/**
	 * The generation of sealed access this record was committed with, so a
	 * record's details never meet another generation's URL. Absent on one
	 * never made ready.
	 */
	readonly generation?: string;
};

/** One environment's (or one preview's) instance of a resource, which Telos created and provisions, and removes. */
export type ManagedInstance = RecordFields &
	ResourceState & {
		/**
		 * The environment instance of the same resource this one was forked
		 * from. Forking decides only how the instance starts, never how long
		 * it lasts.
		 */
		readonly forkOf?: EnvironmentInstanceRef;
		/** Stable identifier used by resource providers to reconcile an interrupted create. */
		readonly provisionId?: string;
		/** Who owns it, and so how long it lasts (`removedWithOwner`). */
		readonly owner: Target;
		readonly source: "telos";
	};

/** The provider spec of an external database, as it is stored. */
export type ExternalProviderSpec = {
	readonly [EXTERNAL_PROVIDER]: Readonly<Record<string, unknown>>;
};

/**
 * An external database, recorded by its connection URL
 * (`adoptExternalResource`): always ready, always an environment's, never
 * forked or claimed. `details.host` tells two apart on a page.
 */
export type ExternalInstance = Omit<RecordFields, "generation" | "details"> & {
	readonly provider: ExternalProviderSpec;
	readonly status: "ready";
	readonly generation: string;
	readonly details: Readonly<Record<string, string>> & {
		readonly host: string;
	};
	readonly owner: EnvironmentTarget;
	readonly source: "external";
	/** Never forked: nothing was copied. */
	readonly forkOf?: undefined;
};

/**
 * An instance as the host stores and returns it (`decodeResourceInstance`);
 * narrow on `source` to tell who made it: `telos` created it and
 * provisions and removes it, `external` is a database Telos only records
 * the access of.
 */
export type ResourceRecord = ManagedInstance | ExternalInstance;

/**
 * Whether an instance goes when its owner does: the one statement of an
 * instance's lifetime. A preview's is removed with the preview; an
 * environment's stays until deleted on purpose, even when the
 * environment's application is torn down.
 */
export function removedWithOwner(instance: {
	readonly owner: Target;
}): boolean {
	return instance.owner.kind === "preview";
}

/** The stage an instance is filed under: its owner's name. Records, secrets, and Pulumi state are kept under it. */
export function instanceStage(instance: { readonly owner: Target }): string {
	return instance.owner.name;
}

/** Whether `target` owns the instance. */
export function heldBy(instance: ResourceRecord, target: Target): boolean {
	return sameTarget(instance.owner, target);
}

/** Why `target` cannot use or provision the instance filed under its stage: one owned by another target of the same name. */
export function ownerProblem(
	instance: ResourceRecord,
	target: Target,
): string | undefined {
	if (heldBy(instance, target)) return undefined;
	const asked =
		target.kind === "preview"
			? targetLabel(target)
			: `environment ${target.name}`;
	const { owner } = instance;
	return `${instance.kind} ${instance.name} in ${owner.name} belongs to ${owner.kind === "preview" ? targetLabel(owner) : `environment ${owner.name}`}, not ${asked}.`;
}

/**
 * Whether an instance placed on `spec` is made as a copy when forked: only
 * on a provider that forks `kind`. Elsewhere a fork starts empty and
 * records no `forkOf`.
 */
export function forksOn(spec: unknown, kind: ResourceKind): boolean {
	const placement = readPlacement(spec);
	return placement !== undefined && packageForks(placement.provider, kind);
}

/** What a claiming transition says when the record changed between reading and writing it. */
export function workedOnElsewhere(ref: {
	readonly kind: string;
	readonly name: string;
	readonly owner: Target;
}): string {
	return `${ref.kind} ${ref.name} in ${instanceStage(ref)} changed while this was starting: it is being worked on elsewhere. Try again once that has finished.`;
}

/** What an application needs to use a database. Sealed by the workspace, never part of the record. */
export type DatabaseAccess = {
	/** What runtimes connect with. */
	readonly url: string;
	/** What migrations connect with, when it differs. */
	readonly directUrl?: string;
};

export type BucketAccess = {
	readonly kind: "s3";
	readonly accountId: string;
	readonly bucket: string;
	readonly region: string;
};

export type CacheAccess = {
	readonly kind: "upstash";
	readonly url: string;
	readonly token: string;
};

export type ResourceAccess = DatabaseAccess | BucketAccess | CacheAccess;

/**
 * Which resource answers each name the application declares, per kind. A
 * declared name with no entry is answered by the resource of the same name.
 */
export type ResourceBindings = {
	readonly buckets?: Readonly<Record<string, string>>;
	readonly caches?: Readonly<Record<string, string>>;
	readonly databases?: Readonly<Record<string, string>>;
};

const KIND_BINDINGS = {
	database: "databases",
	bucket: "buckets",
	cache: "caches",
} as const satisfies Record<ResourceKind, keyof ResourceBindings>;

/** The resource a declared name is bound to in an environment. */
export function boundResource(
	bindings: ResourceBindings | undefined,
	kind: ResourceKind,
	declared: string,
): string {
	return bindings?.[KIND_BINDINGS[kind]]?.[declared] ?? declared;
}

/**
 * Why the declared databases cannot each have their own resource. Each
 * database keeps one migration ledger keyed by file name, so two
 * declarations answered by one resource would skip each other's migrations.
 */
export function databaseBindingProblems(
	declared: readonly string[],
	bindings: ResourceBindings | undefined,
	where?: string,
): readonly string[] {
	const byResource = new Map<string, string[]>();
	for (const name of new Set(declared)) {
		const resource = boundResource(bindings, "database", name);
		byResource.set(resource, [...(byResource.get(resource) ?? []), name]);
	}
	return [...byResource]
		.filter(([, names]) => names.length > 1)
		.map(
			([resource, names]) =>
				`${where ? `${where}: ` : ""}the database ${resource} would answer ${listWords(names)}. A database answers one declared name: bind all but one of them to another database.`,
		);
}

/** "A", "A and B", "A, B and C". */
export const listWords = (names: readonly string[]) =>
	names.length < 2
		? names.join("")
		: `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** Resource names follow declared names: a letter, then letters and digits. */
export const RESOURCE_NAME = /^[A-Za-z][A-Za-z0-9]*$/u;

export function resourceNameProblem(name: string): string | undefined {
	if (RESOURCE_NAME.test(name) && name.length <= 40) return undefined;
	return `Resource name "${name}" must start with a letter and hold only letters and digits, at most 40.`;
}

/** Problems with an environment's bindings as data. */
export function bindingProblems(
	bindings: unknown,
	where: string,
): readonly string[] {
	if (bindings === undefined) return [];
	if (!bindings || typeof bindings !== "object" || Array.isArray(bindings))
		return [`${where}: bindings must be an object.`];
	const problems: string[] = [];
	for (const [key, map] of Object.entries(bindings)) {
		if (!Object.values(KIND_BINDINGS).some((kindKey) => kindKey === key)) {
			problems.push(`${where}: bindings.${key} is not a kind that binds.`);
			continue;
		}
		if (!map || typeof map !== "object" || Array.isArray(map)) {
			problems.push(`${where}: bindings.${key} must map names to resources.`);
			continue;
		}
		for (const [declared, resource] of Object.entries(map)) {
			if (typeof resource !== "string" || !RESOURCE_NAME.test(resource))
				problems.push(
					`${where}: bindings.${key}.${declared} must name a resource.`,
				);
		}
	}
	return problems;
}

/** One instance, named by its kind, resource name, and owner. The project is implied by where the reference is kept. */
export type ResourceInstanceRef = {
	readonly kind: ResourceKind;
	readonly name: string;
	readonly owner: Target;
};

/** An environment's instance: the only kind a fork is made from. */
export type EnvironmentInstanceRef = ResourceInstanceRef & {
	readonly owner: EnvironmentTarget;
};

/**
 * Whether `record` is filed where `ref` points: the same kind and name,
 * under the stage of `ref`'s owner. It compares where a record is filed,
 * not who owns it (`heldBy`).
 */
export function filedAt(
	record: {
		readonly kind: ResourceKind;
		readonly name: string;
		readonly owner: Target;
	},
	ref: ResourceInstanceRef,
): boolean {
	return (
		record.kind === ref.kind &&
		record.name === ref.name &&
		instanceStage(record) === targetStage(ref.owner)
	);
}

/**
 * What a preview does for one resource its base binds: own an instance
 * (forked or fresh), or share its base's. Decided once, by the deploy that
 * first needs it, and kept on the preview's record; later changes to the
 * base's settings do not change it.
 */
export type PreviewResourceUse =
	| OwnedResourceUse
	| {
			readonly kind: ResourceKind;
			readonly name: string;
			readonly use: "share";
			/** The instance it uses: an environment's, its base's. */
			readonly instance: EnvironmentInstanceRef;
	  };

/** A preview's decision to own an instance of a resource. */
type OwnedResourceUse = {
	readonly kind: ResourceKind;
	readonly name: string;
	readonly use: "own";
	/**
	 * What the instance was meant to start as: `fork` where the base's
	 * provider forks (`forksOn`), else `fresh`. This is the intent; the
	 * instance's own `forkOf` is the fact, and is what to read for where
	 * a preview's data came from.
	 */
	readonly data: "fork" | "fresh";
};

/** Whether a decision names `ref` as an instance it shares: such an instance is in use. */
export function sharesInstance(
	use: PreviewResourceUse,
	ref: ResourceInstanceRef,
): boolean {
	return use.use === "share" && filedAt(use.instance, ref);
}

function sortedInstances<T extends ResourceRecord>(
	instances: readonly T[],
): readonly T[] {
	return [...instances].sort(
		(left, right) =>
			left.kind.localeCompare(right.kind) ||
			left.name.localeCompare(right.name),
	);
}

/** The instances one environment or preview holds (see `heldBy`), by kind then name. */
export function instancesOf<T extends ResourceRecord>(
	instances: readonly T[],
	target: Target,
): readonly T[] {
	return sortedInstances(
		instances.filter((instance) => heldBy(instance, target)),
	);
}

/** The secret stage holding values every environment of a project reads when it has none of its own. Reserved. */
export const PROJECT_SECRETS_STAGE = "_project";
