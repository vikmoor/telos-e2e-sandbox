import {
	type DeploymentFootprint,
	type DeploymentReceipt,
	documentSpecs,
	filedAt,
	type Host,
	instanceStage,
	outstandingFootprints,
	ownerProblem,
	previewTarget,
	type ResourceInstanceRef,
	type ResourceRecord,
	readConsoleQueues,
	readProjects,
	receiptResources,
	type StoredConfigDocument,
	sharesInstance,
	specConnection,
	type Target,
	targetEnvironment,
	targetLabel,
	targetStage,
} from "telos/platform";

/**
 * Who uses a resource instance, and so what removing it would break. This
 * module holds the one rule for removing an instance; `destroyResource` and
 * the console both ask it. It reads only workspace records, so the console
 * can use it without the rest of the control plane.
 */

/**
 * Something that uses an instance: a target's deployed application, a
 * deploy of a target that did not complete and may have given it to the
 * application, or a preview recorded to share it.
 */
export type InstanceConsumer =
	| {
			/** The deployed application of `target` is bound to it, as `names`. */
			readonly by: "deploy";
			readonly target: Target;
			readonly names: readonly string[];
	  }
	| {
			/**
			 * A deploy of `target` that has not completed (its footprint is
			 * outstanding) was to hand it to the application: what runs there
			 * may use it until a deploy of the target completes, or the target
			 * is removed.
			 */
			readonly by: "attempt";
			readonly target: Target;
			readonly footprint: DeploymentFootprint;
	  }
	| {
			/** A preview is recorded to share it, deployed yet or not. */
			readonly by: "share";
			readonly target: Target;
	  };

export type InstanceUseContext = {
	/**
	 * A target removed together with the instance, such as an environment
	 * being torn down with what was made for it: its own deploy no longer
	 * counts as a use.
	 */
	readonly with?: Target;
	/** Current receipts as the caller has settled them further (the console, with frozen settings); the host's otherwise. */
	readonly receipts?: readonly DeploymentReceipt[];
	/**
	 * Footprints as the caller already read them (the console's
	 * inventory); the host's otherwise. Only those still outstanding
	 * (`outstandingFootprints`) count.
	 */
	readonly footprints?: readonly DeploymentFootprint[];
};

/**
 * Every current use of an instance across the project: each target whose
 * current receipt used it, each target
 * with an outstanding footprint naming it (a deploy that did not complete
 * may have given it to the application), and each preview whose record
 * says it shares it.
 */
export async function instanceConsumers(
	host: Host,
	project: string,
	ref: ResourceInstanceRef,
	context: InstanceUseContext = {},
): Promise<readonly InstanceConsumer[]> {
	const [receipts, previews, footprints] = await Promise.all([
		context.receipts ?? host.records.listReceipts(project),
		host.records.listPreviews(project),
		context.footprints ?? host.records.listFootprints(project),
	]);
	const excluded = (stage: string) =>
		context.with !== undefined && targetStage(context.with) === stage;
	const consumers: InstanceConsumer[] = [];
	for (const receipt of receipts) {
		if (excluded(receipt.stage)) continue;
		// A database the stage realized itself uses no instance.
		const names = receiptResources(receipt).flatMap((database) =>
			database.instance && filedAt(database.instance, ref)
				? [database.name]
				: [],
		);
		if (names.length === 0) continue;
		consumers.push({ by: "deploy", target: receipt.target, names });
	}
	// Any unresolved attempt naming it holds it (the newest speaks for its target); a receipt that uses it already does.
	const unresolved = [...outstandingFootprints(footprints, receipts)].sort(
		(a, b) => b.at.localeCompare(a.at),
	);
	for (const footprint of unresolved) {
		const stage = targetStage(footprint.target);
		if (excluded(stage)) continue;
		if (!footprint.instances.some((used) => filedAt(used, ref))) continue;
		if (consumers.some((consumer) => targetStage(consumer.target) === stage))
			continue;
		consumers.push({ by: "attempt", target: footprint.target, footprint });
	}
	for (const preview of previews) {
		if (excluded(preview.name)) continue;
		if (consumers.some((consumer) => consumer.target.name === preview.name))
			continue;
		if (preview.resources.some((use) => sharesInstance(use, ref)))
			consumers.push({
				by: "share",
				target: previewTarget(preview),
			});
	}
	return consumers;
}

/** The instances forked from `ref`: copies that branch from its data. */
export function forksOf(
	instances: readonly ResourceRecord[],
	ref: ResourceInstanceRef,
): readonly ResourceRecord[] {
	return instances.filter(
		(other) => other.forkOf !== undefined && filedAt(other.forkOf, ref),
	);
}

function consumerProblem(
	ref: ResourceInstanceRef,
	consumer: InstanceConsumer,
): string {
	const stage = targetStage(ref.owner);
	const what = `${ref.kind} ${ref.name}`;
	if (consumer.by === "share")
		return `${what} in ${stage} is shared with ${targetLabel(consumer.target)}, which is recorded to use it. Remove that preview first.`;
	if (consumer.by === "attempt") {
		const { footprint } = consumer;
		const by = targetStage(consumer.target);
		const attempt = `a ${footprint.removal ? "removal" : "deploy"} of ${targetLabel(consumer.target)} (${footprint.attempt}, started ${footprint.at}) that ${footprint.removal ? "used" : "was to use"} it did not complete`;
		return `${what} in ${stage} may be used by what runs in ${by}: ${attempt}, so its application may be using it now. Deploy ${by} again successfully, or remove it, first.`;
	}
	const names = consumer.names.join(", ");
	if (targetStage(consumer.target) === stage)
		return `${what} is used by the deployed application in ${stage} (as ${names}). Bind ${consumer.names.length === 1 ? "that name" : "those names"} to another ${ref.kind} and deploy first, or destroy the environment.`;
	return `${what} in ${stage} is shared with ${targetLabel(consumer.target)} (as ${names}), whose deployed application uses it. Remove that preview first.`;
}

/**
 * Why an instance cannot be removed now, or nothing when it can. This is
 * the one statement of the rule; every path that removes an instance asks
 * it. Refused while:
 *
 * - the record on file is someone else's than `ref.owner`;
 * - any current deploy of the project used it (its own environment's, or a
 *   preview's that shares it);
 * - a deploy that did not complete was to hand it to the application (an
 *   outstanding `DeploymentFootprint` names it), until a deploy of that
 *   target completes or the target is removed;
 * - a preview is recorded to share it;
 * - an instance was forked from it;
 * - work is in flight on it, where the caller knows (`inFlight`).
 */
export async function instanceDeletionProblems(
	host: Host,
	project: string,
	ref: ResourceInstanceRef,
	context: InstanceUseContext & { readonly inFlight?: boolean } = {},
): Promise<readonly string[]> {
	const problems: string[] = [];
	const record = await host.records.getResource(
		project,
		targetStage(ref.owner),
		ref.kind,
		ref.name,
	);
	const foreign = record && ownerProblem(record, ref.owner);
	if (foreign) return [foreign];
	if (context.inFlight)
		problems.push(`${ref.name} is already being worked on.`);
	for (const consumer of await instanceConsumers(host, project, ref, context))
		problems.push(consumerProblem(ref, consumer));
	const forks = forksOf(await host.records.listResources(project), ref);
	if (forks.length > 0)
		problems.push(
			`${ref.kind} ${ref.name} in ${targetStage(ref.owner)} is the base of the fork(s) in ${forks.map(instanceStage).join(", ")}. Remove those first.`,
		);
	return problems;
}

/** What one project holds that may take its credential from a connection, as stored. */
export type ConnectionHolder = {
	readonly project: string;
	/** Its settings document, in whichever shape it was written. */
	readonly config: StoredConfigDocument | undefined;
	/** Every resource instance. */
	readonly instances: readonly ResourceRecord[];
	/** Its repository, from its project record, when it has one. */
	readonly repository?: string;
};

/** The workspace's one GitHub connection, through which every project's repository is read. */
export const GITHUB_CONNECTION = "github";

/**
 * Why removing the connection `id` would strand something, from the
 * workspace's records alone: the shared half of the rule, which the CLI
 * asks as it is and the console adds the work it queues to. A connection
 * is depended on by:
 *
 * - each resource instance whose recorded provider spec resolves to it
 *   (`specConnection`, the resolution a deploy and a resource job use,
 *   with a spec naming none resolving to its provider's default
 *   connection): removing or changing the instance needs it;
 * - each configured environment whose `provider`, `dns`, or a service's
 *   spec resolves to it, in the stored document: its next deploy, and its
 *   previews', need it;
 * - for `github`, each project with a repository, which is read through
 *   the GitHub App.
 *
 * Resolution is by exact id: a spec that names `neon` (or none) depends on
 * `neon`, never on `neon:work`, so removing a default connection never
 * re-points what used it at another account; it is refused while anything
 * resolves to it. Receipts are not consulted: they record which packages
 * realized a stage, not through which connection.
 */
export function connectionUseProblems(
	id: string,
	holders: readonly ConnectionHolder[],
): readonly string[] {
	const problems: string[] = [];
	for (const holder of holders) {
		const instances = holder.instances.filter(
			(instance) => specConnection(instance.provider) === id,
		);
		if (instances.length > 0)
			problems.push(
				`${holder.project} holds ${instances.map((instance) => `${instance.kind} ${instance.name} in ${instanceStage(instance)}`).join(", ")} through ${id}. Delete ${instances.length === 1 ? "it" : "them"} first.`,
			);
		const environments = new Map<string, string[]>();
		for (const use of documentSpecs(holder.config))
			if (specConnection(use.spec) === id)
				environments.set(use.environment, [
					...(environments.get(use.environment) ?? []),
					use.slot,
				]);
		for (const [environment, slots] of environments)
			problems.push(
				`${holder.project}: environment ${environment} uses ${id} for ${slots.join(", ")}. Pick another connection in its settings first.`,
			);
		if (id === GITHUB_CONNECTION && holder.repository)
			problems.push(
				`${holder.project} reads its repository ${holder.repository} through ${id}. Remove the project first.`,
			);
	}
	return problems;
}

/**
 * What every project of the workspace holds that may depend on a
 * connection: the records `connectionUseProblems` reads, for each project
 * with a record or that the host lists, and each of `also` (a host that
 * does not list a project holding only resources, such as the local one,
 * which keeps one project's records, is told the caller's).
 */
export async function connectionHolders(
	host: Host,
	also: readonly string[] = [],
): Promise<readonly ConnectionHolder[]> {
	const [names, records] = await Promise.all([
		host.records.listProjects(),
		readProjects(host),
	]);
	const projects = [
		...new Set([...records.map((record) => record.name), ...names, ...also]),
	];
	return Promise.all(
		projects.map(async (project) => {
			const [config, instances] = await Promise.all([
				host.records.getConfig(project),
				host.records.listResources(project),
			]);
			const repository = records.find(
				(record) => record.name === project,
			)?.repository;
			return {
				project,
				config,
				instances,
				...(repository ? { repository } : {}),
			};
		}),
	);
}

/**
 * The console's work in flight that will use the connection `id`, read
 * from its stored queues so the CLI sees it too: resource
 * jobs queued or running that create an instance whose spec resolves to
 * it, and deploys queued or running whose frozen settings for their
 * target's environment resolve to it.
 */
export async function queuedConnectionProblems(
	host: Pick<Host, "secrets">,
	id: string,
): Promise<readonly string[]> {
	const { jobs, runs } = await readConsoleQueues(host);
	const active = (status: string) =>
		status === "queued" || status === "running";
	const problems: string[] = [];
	for (const job of jobs) {
		if (
			active(job.status) &&
			job.action === "create" &&
			specConnection(job.provider) === id
		)
			problems.push(
				`${job.project}: ${job.kind} ${job.name} is being created in ${job.owner.name} through ${id}.`,
			);
	}
	for (const run of runs) {
		if (!active(run.status)) continue;
		const { project, config, target } = run.request;
		// A preview's settings are its base's.
		const base = targetEnvironment(target);
		const slots = documentSpecs(config)
			.filter(
				(use) => use.environment === base && specConnection(use.spec) === id,
			)
			.map((use) => use.slot);
		if (slots.length > 0)
			problems.push(
				`${project}: a deploy of ${target.name} is queued or running with ${id} (${slots.join(", ")}).`,
			);
	}
	return problems;
}

/**
 * Why the connection `id` cannot be removed now, from what the workspace
 * holds: the records (`connectionUseProblems`) and the console's work in
 * flight (`queuedConnectionProblems`). Empty when nothing depends on it.
 * Replacing its credential in place is not a removal and asks nothing.
 */
export async function connectionRemovalProblems(
	host: Host,
	id: string,
	options: { readonly projects?: readonly string[] } = {},
): Promise<readonly string[]> {
	const [holders, queued] = await Promise.all([
		connectionHolders(host, options.projects),
		queuedConnectionProblems(host, id),
	]);
	return [...connectionUseProblems(id, holders), ...queued];
}
