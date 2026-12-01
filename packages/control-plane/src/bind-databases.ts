import {
	type Host,
	newClaim,
	type PreviewResourceUse,
	type Provider,
	type ProviderSpec,
	previewBaseProblem,
	previewDataRule,
	type ResourceKind,
	type ResourceRecord,
	sameTarget,
	targetStage,
} from "telos/platform";
import { resolveBindings } from "./bindings.ts";
import { materializeProvider } from "./document.ts";
import { updatePreview } from "./previews.ts";
import {
	accessBindings,
	type BoundResource,
	DEPLOY_TAKE_OVER,
	isBoundDatabase,
	provisionResource,
	type ResourceRunner,
	type Unbound,
	unboundMessage,
} from "./resources.ts";
import { entryRoute, type StageScope } from "./scope.ts";
import { readStageSecret } from "./secrets.ts";

/**
 * The resource behind every database the application declares. An
 * environment never creates one here: a declared name with nothing bound
 * stops the deploy. A preview decides once per resource whether to share
 * its base's instance or own one (`PreviewResourceUse`), keeps that on its
 * record, and makes any instance it owns on its first deploy.
 */
export async function bindResources(options: {
	readonly root: string;
	readonly host: Host;
	readonly project: string;
	/** The environment or preview deploying, resolved once by the caller. */
	readonly scope: StageScope;
	readonly declared: readonly string[];
	readonly kind?: ResourceKind;
	readonly runner?: ResourceRunner;
	/** How a recorded provider spec becomes a provider; its package by default. */
	readonly materialize?: (
		spec: ProviderSpec,
		where: string,
	) => Promise<Provider>;
	readonly log?: (message: string) => void;
}): Promise<readonly BoundResource[]> {
	const { root, host, project, scope, declared, kind = "database" } = options;
	const { target, entry } = scope;
	const stage = targetStage(target);
	const log = options.log ?? (() => undefined);
	if (declared.length === 0) return [];
	const materialize =
		options.materialize ??
		(async (spec, where) =>
			(await materializeProvider(spec, { root, host, where })) as Provider);
	// In the order the application declares them.
	const ordered = (all: readonly BoundResource[]) =>
		declared.flatMap((name) =>
			all.filter((database) => database.declared === name),
		);
	const resolve = async (uses: readonly PreviewResourceUse[]) =>
		resolveBindings({
			target,
			bindings: entry.bindings,
			declared,
			kind,
			instances: await host.records.listResources(project),
			uses,
			...(scope.previewSettings
				? {
						rule: (resource: string) =>
							previewDataRule(scope.previewSettings, resource),
					}
				: {}),
		});
	if (scope.previewSettings === undefined) {
		const resolved = await resolve([]);
		// Two declared names answered by one resource would skip each other's migrations.
		if (resolved.conflicts.length > 0)
			throw new Error(resolved.conflicts.join("\n"));
		const { bound, unbound } = await accessBindings(
			host,
			project,
			resolved.names,
		);
		if (unbound.length > 0)
			throw new Error(unboundMessage(stage, unbound, kind));
		return ordered(bound);
	}
	const { previewSettings } = scope;
	let instances: readonly ResourceRecord[] = [];
	let first: Awaited<ReturnType<typeof resolve>> | undefined;
	// Decisions are written to the preview's record, over the record they were made from, before anything is made.
	await updatePreview(host, project, stage, async (record) => {
		// A preview's entry is its base's: its provider says where the preview is removed.
		const problem = previewBaseProblem(target, record, entryRoute(entry));
		if (problem) throw new Error(problem);
		instances = await host.records.listResources(project);
		const recorded = record?.resources ?? [];
		first = await resolve(recorded);
		if (first.conflicts.length > 0) throw new Error(first.conflicts.join("\n"));
		if (record && first.uses.length !== recorded.length)
			return { ...record, resources: first.uses };
		return undefined;
	});
	if (!first) throw new Error(`Preview ${stage}: no resource decisions made.`);
	const connected = await accessBindings(host, project, first.names);
	// An instance of its own the workspace holds no access for is provisioned again, as one still to be made.
	const reconnect = connected.unbound.flatMap((entry) =>
		entry.status === "no-access" && sameTarget(entry.instance.owner, target)
			? [entry.resource]
			: [],
	);
	const wanted = new Map<string, ResourceRecord>();
	for (const made of connected.toCreate) wanted.set(made.resource, made.from);
	for (const resource of reconnect) {
		const from = first.names.find(
			(entry) => entry.resource === resource && entry.status === "bound",
		);
		const base = instances.find(
			(instance) =>
				instance.kind === kind &&
				instance.name === resource &&
				(kind === "database"
					? instance.owner.kind === "environment" &&
						instance.owner.name === previewSettings.base
					: sameTarget(instance.owner, target)) &&
				instance.status === "ready",
		);
		if (from && base) wanted.set(resource, base);
	}
	for (const [resource, source] of wanted) {
		const use = first.uses.find(
			(candidate) => candidate.kind === kind && candidate.name === resource,
		);
		const fork = use?.use === "own" && use.data === "fork";
		log(
			`${kind} ${resource}: ${fork ? `forking ${previewSettings.base}'s` : "creating a fresh one"} for ${stage}`,
		);
		await provisionResource({
			root,
			host,
			project,
			target,
			kind,
			name: resource,
			spec: source.provider,
			provider: await materialize(
				source.provider,
				`${kind} ${resource} in ${targetStage(source.owner)}`,
			),
			readSecret: readStageSecret,
			claim: newClaim("deploy"),
			takeOver: DEPLOY_TAKE_OVER,
			...(fork
				? {
						forkOf: {
							kind,
							name: resource,
							owner: { kind: "environment", name: previewSettings.base },
						},
					}
				: {}),
			...(options.runner ? { runner: options.runner } : {}),
			log,
		});
	}
	const settled =
		wanted.size > 0
			? await accessBindings(host, project, (await resolve(first.uses)).names)
			: connected;
	const unbound = [
		...settled.unbound,
		// Whatever is still to be made could not be: its base's instance is gone or changed.
		...settled.toCreate.map(
			(entry): Unbound => ({
				declared: entry.declared,
				resource: entry.resource,
				status: "missing",
				instance: entry.instance,
			}),
		),
	];
	if (unbound.length > 0)
		throw new Error(
			`${unboundMessage(stage, unbound, kind)}\nA preview needs its base environment's resources: create them in ${previewSettings.base}.`,
		);
	return ordered(settled.bound);
}

export async function bindDatabases(
	options: Omit<Parameters<typeof bindResources>[0], "kind">,
) {
	return (await bindResources(options)).filter(isBoundDatabase);
}
