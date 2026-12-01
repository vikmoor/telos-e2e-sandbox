import {
	boundResource,
	databaseBindingProblems,
	type EnvironmentInstanceRef,
	filedAt,
	forksOn,
	type OperationClaim,
	ownerProblem,
	type PreviewData,
	type PreviewDatabaseRule,
	type PreviewResourceUse,
	provisionFailedAfterReady,
	type ResourceBindings,
	type ResourceInstanceRef,
	type ResourceKind,
	type ResourceRecord,
	type ResourceState,
	stateOf,
	type Target,
	targetStage,
} from "telos/platform";

/**
 * What answers each database name the application declares: the one
 * statement of it, shared by the deploy and the console. It reads only the
 * records the caller passes in.
 */

/** One declared name and the resource it is bound to. */
type Named = {
	/** The name the application declares. */
	readonly declared: string;
	/** The resource bound to it: the binding's, or the same name. */
	readonly resource: string;
};

/** A record that can answer a binding: one that is ready. */
export type ReadyRecord = Extract<ResourceRecord, { readonly status: "ready" }>;

/** A state that does not answer a binding and is not a failed removal. */
export type UnreadyState = Exclude<ResourceState, { readonly status: "ready" }>;

/**
 * What answers one declared name. Every variant names the instance it is
 * about (`instance`): the one answering, the one that would, or the one in
 * the way.
 */
export type BindingResolution = Named &
	(
		| {
				/** The target's own ready instance answers. */
				readonly status: "bound";
				readonly instance: ResourceInstanceRef;
				readonly record: ReadyRecord;
		  }
		| {
				/** A preview shares another target's (its base's) ready instance, as its record says. */
				readonly status: "shared";
				readonly instance: ResourceInstanceRef;
				readonly record: ReadyRecord;
		  }
		| {
				/**
				 * A preview owns an instance it does not have yet, or whose
				 * provision failed: its deploy makes it, forked from the base's
				 * ready instance or empty.
				 */
				readonly status: "to-create";
				/** The preview's own instance, to be made. */
				readonly instance: ResourceInstanceRef;
				/** The base's ready instance it copies, or takes its provider from. */
				readonly from: ResourceRecord;
				readonly data: PreviewData;
		  }
		| {
				/**
				 * A preview's own instance a deploy started making and did not
				 * finish: it is provisioning under a deploy's claim
				 * (`resumableByDeploy`). Its deploy takes that work over through
				 * the claim's compare-and-set (`DEPLOY_TAKE_OVER`) and finishes
				 * it, from the base's ready instance as `to-create` would.
				 */
				readonly status: "to-resume";
				/** The preview's own instance, in flight. */
				readonly instance: ResourceInstanceRef;
				/** The base's ready instance it copies, or takes its provider from. */
				readonly from: ResourceRecord;
				readonly data: PreviewData;
				/** The claim of the deploy that stopped, which the next one takes over. */
				readonly claim: OperationClaim;
		  }
		| {
				/** Nothing is filed where the answer would be. */
				readonly status: "missing";
				/** Where it would have to be created: the target's own, or a preview's base's. */
				readonly instance: ResourceInstanceRef;
		  }
		| {
				/** Being created or removed, or a failed provision nothing retries here. */
				readonly status: "not-ready";
				readonly instance: ResourceInstanceRef;
				readonly state: UnreadyState;
				/** A failed provision of an instance that was ready before (`provisionFailedAfterReady`): the access it was last committed with is not used either. */
				readonly wasReady?: true;
		  }
		| {
				/** Its removal failed: it probably still exists, and is retried only as a removal. */
				readonly status: "removal-failed";
				readonly instance: ResourceInstanceRef;
				readonly error: string;
		  }
		| {
				/** What is filed there belongs to someone else of the same name. */
				readonly status: "foreign";
				readonly instance: ResourceInstanceRef;
				readonly problem: string;
		  }
		| {
				/** Another declared name resolves to the same resource (see `databaseBindingProblems`). */
				readonly status: "conflict";
				readonly problem: string;
		  }
	);

export type ResolvedBindings = {
	/** One per declared name, in the order given. */
	readonly names: readonly BindingResolution[];
	/**
	 * For a preview: its resource decisions, the recorded ones and any
	 * decided here for a resource its record did not cover. A deploy writes
	 * them to the preview's record before making anything.
	 */
	readonly uses: readonly PreviewResourceUse[];
	/** Declared names that resolve to one resource; a deploy stops on any. */
	readonly conflicts: readonly string[];
};

/**
 * Whether a deploy may take over work in flight under `held`: only another
 * deploy's. Deploys of a project never overlap each other or its resource
 * jobs, so a deploy's claim on file while a deploy runs belongs to one
 * that stopped.
 */
export function resumableByDeploy(held: OperationClaim): boolean {
	return held.by === "deploy";
}

/**
 * Resolve every declared database of `target`. Nothing is created or read
 * here; `instances` are the project's records and `uses` a preview's
 * recorded decisions.
 *
 * An environment is answered by its own instance of the bound resource. A
 * preview follows its decision per resource: `share` is answered by the
 * shared instance; `own` by its own instance, or, while it has none or its
 * provision failed and its base's is ready, by one its deploy makes. A
 * resource its record does not decide is decided by `rule` (the base's
 * preview settings) once the base holds an instance: shared when the rule
 * says `share` or the base's is an external database, owned otherwise.
 *
 * A preview's own instance a deploy left provisioning is `to-resume`; any
 * other instance in flight is `not-ready`.
 *
 * An instance whose removal failed never answers: it may be half gone, so
 * no deploy uses it and none makes it again; it is reported as such.
 */
export function resolveBindings(options: {
	readonly target: Target;
	readonly bindings?: ResourceBindings | undefined;
	readonly declared: readonly string[];
	readonly kind?: ResourceKind;
	readonly instances: readonly ResourceRecord[];
	/** For a preview: its recorded decisions. */
	readonly uses?: readonly PreviewResourceUse[];
	/** For a preview: what its base's settings say for a resource it has not decided. */
	readonly rule?: (resource: string) => PreviewDatabaseRule;
}): ResolvedBindings {
	const { target, bindings, declared, instances, kind = "database" } = options;
	const conflicts =
		kind === "database" ? databaseBindingProblems(declared, bindings) : [];
	/** Why the names answered by `resource` conflict, or undefined when only one is. */
	const conflictOf = (resource: string) =>
		kind === "database"
			? databaseBindingProblems(
					declared.filter(
						(name) => boundResource(bindings, kind, name) === resource,
					),
					bindings,
				)[0]
			: undefined;
	const filed = (ref: ResourceInstanceRef) =>
		instances.find((instance) => filedAt(instance, ref));
	const uses: PreviewResourceUse[] = [...(options.uses ?? [])];
	const useOf = (resource: string) =>
		uses.find((use) => use.kind === kind && use.name === resource);
	const refOf = (resource: string, owner: Target): ResourceInstanceRef => ({
		kind,
		name: resource,
		owner,
	});

	/** What the instance at `ref` says, answering as `answered` when ready. */
	const at = (
		named: Named,
		ref: ResourceInstanceRef,
		answered: "bound" | "shared",
	): BindingResolution => {
		const record = filed(ref);
		if (!record) return { ...named, status: "missing", instance: ref };
		const problem = ownerProblem(record, ref.owner);
		if (problem) return { ...named, status: "foreign", instance: ref, problem };
		if (record.status === "ready")
			return { ...named, status: answered, instance: ref, record };
		if (record.status === "failed" && record.during === "destroy")
			return {
				...named,
				status: "removal-failed",
				instance: ref,
				error: record.error,
			};
		return {
			...named,
			status: "not-ready",
			instance: ref,
			state: stateOf(record) as UnreadyState,
			...(provisionFailedAfterReady(record) ? { wasReady: true } : {}),
		};
	};

	const resolveOne = (name: string): BindingResolution => {
		const resource = boundResource(bindings, kind, name);
		const named = { declared: name, resource };
		const problem = conflictOf(resource);
		if (problem) return { ...named, status: "conflict", problem };
		if (target.kind === "environment")
			return at(named, refOf(resource, target), "bound");
		const base: EnvironmentInstanceRef = {
			kind,
			name: resource,
			owner: { kind: "environment", name: target.environment },
		};
		const baseRecord = filed(base);
		const baseProblem = baseRecord && ownerProblem(baseRecord, base.owner);
		let use = useOf(resource);
		if (!use && baseRecord && !baseProblem) {
			const rule =
				kind === "database" ? (options.rule?.(resource) ?? "fork") : "fresh";
			// A database Telos did not create cannot be forked or made afresh, so a preview always shares it.
			use =
				rule === "share" || baseRecord.source !== "telos"
					? { kind, name: resource, use: "share", instance: base }
					: {
							kind,
							name: resource,
							use: "own",
							// What its instance starts as, on the base's provider: a copy only where that provider forks.
							data:
								rule === "fork" && forksOn(baseRecord.provider, kind)
									? "fork"
									: "fresh",
						};
			uses.push(use);
		}
		if (use && use.use === "share") return at(named, use.instance, "shared");
		const own = refOf(resource, target);
		const mine = filed(own);
		const retrying =
			mine?.status === "failed" &&
			mine.during === "provision" &&
			!ownerProblem(mine, target);
		const resuming =
			mine?.status === "provisioning" &&
			resumableByDeploy(mine.claim) &&
			!ownerProblem(mine, target)
				? mine.claim
				: undefined;
		if (mine && !retrying && !resuming) return at(named, own, "bound");
		const data: PreviewData =
			use?.use === "own" ? use.data : kind === "database" ? "fork" : "fresh";
		// A fresh preview instance can be retried in its recorded placement even when the base's resource has changed.
		if (kind !== "database" && mine && (retrying || resuming))
			return resuming
				? {
						...named,
						status: "to-resume",
						instance: own,
						from: mine,
						data,
						claim: resuming,
					}
				: { ...named, status: "to-create", instance: own, from: mine, data };
		// A new preview instance needs its base's resource to determine a placement.
		if (!baseRecord) return { ...named, status: "missing", instance: base };
		if (baseProblem)
			return {
				...named,
				status: "foreign",
				instance: base,
				problem: baseProblem,
			};
		if (baseRecord.status !== "ready") {
			const blocked = at(named, base, "bound");
			// A failed or interrupted provision of its own is shown as its own, when the base cannot be copied anyway.
			return (retrying || resuming) && mine ? at(named, own, "bound") : blocked;
		}
		if (resuming)
			return {
				...named,
				status: "to-resume",
				instance: own,
				from: baseRecord,
				data,
				claim: resuming,
			};
		return {
			...named,
			status: "to-create",
			instance: own,
			from: baseRecord,
			data,
		};
	};

	const names = declared.map(resolveOne);
	uses.sort(
		(left, right) =>
			left.kind.localeCompare(right.kind) ||
			left.name.localeCompare(right.name),
	);
	return {
		names,
		uses: target.kind === "preview" ? uses : [],
		conflicts,
	};
}

/** Whether a resolution answers its name now. */
export function answers(
	resolution: BindingResolution,
): resolution is Extract<
	BindingResolution,
	{ readonly status: "bound" | "shared" }
> {
	return resolution.status === "bound" || resolution.status === "shared";
}

/**
 * What to tell someone about one name that does not answer, or undefined
 * when it does or its deploy makes it. `stage` is where the deploy runs.
 */
export function resolutionProblem(
	resolution: BindingResolution,
	stage: string,
): string | undefined {
	const kind = "instance" in resolution ? resolution.instance.kind : "database";
	const named =
		resolution.declared === resolution.resource
			? `${kind} ${resolution.declared}`
			: `${kind} ${resolution.declared} (bound to ${resolution.resource})`;
	switch (resolution.status) {
		case "bound":
		case "shared":
		case "to-create":
		case "to-resume":
			return undefined;
		case "conflict":
			return resolution.problem;
		case "missing": {
			const where = targetStage(resolution.instance.owner);
			return `${named}: no such resource in ${where}. Create it in Telos Console.`;
		}
		case "not-ready":
			return resolution.state.status === "failed"
				? `${named}: the resource is failed, not ready. ${resolution.wasReady ? "It was ready before, and creating it again over that failed, which may have changed it: the access it was last committed with is not used until a create succeeds. Create it again." : "Create it again."}`
				: `${named}: the resource is ${resolution.state.status}, not ready.`;
		case "removal-failed":
			return `${named}: removing resource ${resolution.resource} in ${targetStage(resolution.instance.owner)} failed (${resolution.error}), so it may be partly gone and does not answer deploys. Delete it again${targetStage(resolution.instance.owner) === stage ? ", or bind the name to another resource" : ""}.`;
		case "foreign":
			return `${named}: ${resolution.problem}`;
	}
}
