import {
	connectionHolders,
	connectionRemovalProblems as sharedConnectionProblems,
} from "@telos/control-plane/ownership";
import {
	configuredEnvironments,
	type DeploymentFootprint,
	type DeploymentReceipt,
	documentSpecs,
	instanceStage,
	instancesOf,
	type PreviewRecord,
	type ResourceRecord,
	type StoredConfigDocument,
	specConnection,
	targetEnvironment,
	targetLabel,
	targetStage,
	unresolvedAttemptProblem,
} from "telos/platform";
import { isActive } from "~registry/domain/execution.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import type { Run } from "../deploys/runs.ts";
import type { ResourceJob } from "../resources/jobs.ts";
import type { Inspection } from "../resources/requirements.ts";

/**
 * Everything a project owns, read once: the one inventory that decides
 * which environments a project has, whether an environment's configuration
 * or the whole project can be removed, and whether a project that lost its
 * record still exists.
 */
export type ProjectInventory = {
	readonly project: string;
	/** Its settings document as stored, in whichever shape it was written. */
	readonly config: StoredConfigDocument | undefined;
	/** The current receipt of every stage deployed and not destroyed. */
	readonly receipts: readonly DeploymentReceipt[];
	readonly previews: readonly PreviewRecord[];
	/** Every resource instance. */
	readonly instances: readonly ResourceRecord[];
	/**
	 * Every outstanding stored footprint (`projectFootprints`): a deploy or
	 * removal of its target that did not complete. Its target still holds
	 * what it may have put up.
	 */
	readonly footprints: readonly DeploymentFootprint[];
	/** Resource jobs of the project that are queued or running. */
	readonly jobs: readonly ResourceJob[];
	/** Deploy runs of the project that are queued or running; read only when asked for. */
	readonly runs: readonly Run[];
	/** Requirements inspections of the project that are queued or running; read only when asked for. */
	readonly inspections: readonly Inspection[];
};

/**
 * Read a project's inventory. Records always; with `work`, also the deploy
 * runs and requirements inspections in flight, which only removal needs.
 */
export async function projectInventory(
	project: string,
	options: { readonly work?: boolean } = {},
): Promise<ProjectInventory> {
	const [{ listResourceJobs }, { listRuns }, { projectFootprints }] =
		await Promise.all([
			import("../resources/jobs.ts"),
			import("../deploys/runs.ts"),
			import("../deploys/footprints.ts"),
		]);
	const [config, receipts, previews, instances, jobs, runs, inspections] =
		await Promise.all([
			hostPort.records.getConfig(project),
			hostPort.records.listReceipts(project),
			hostPort.records.listPreviews(project),
			hostPort.records.listResources(project),
			listResourceJobs(),
			options.work ? listRuns() : [],
			options.work
				? import("../resources/requirements.ts").then(({ activeInspections }) =>
						activeInspections(project),
					)
				: [],
		]);
	const footprints = await projectFootprints(project, { receipts });
	return {
		project,
		config,
		receipts,
		previews,
		instances,
		footprints,
		jobs: jobs.filter((job) => job.project === project && isActive(job)),
		runs: runs.filter(
			(run) => run.request.project === project && isActive(run),
		),
		inspections,
	};
}

/** The environments a stored document configures, in whichever shape it was written. */
export { configuredEnvironments };

/** One environment of a project, and what makes it exist. */
export type ProjectEnvironment = {
	readonly name: string;
	/** Its configuration document declares it. */
	readonly configured: boolean;
	/** It has a current receipt: an application is deployed there. */
	readonly deployed: boolean;
	/** Resource instances it holds. */
	readonly resources: number;
	/** Resource jobs queued or running for it. */
	readonly jobs: number;
	/** Previews of it. */
	readonly previews: number;
};

/**
 * Which environments a project has: the one definition. An environment
 * exists while its configuration declares it, an application is deployed
 * there (a receipt whose target is that environment), it holds a resource
 * instance or has resource work queued or running, it has previews, or a
 * deploy or removal of it that did not complete may have left something
 * there (an outstanding footprint). A preview is never one
 * of them, except that a configured name is always an environment (as
 * `resolveTarget` reads it).
 */
export function environmentsOf(
	inventory: ProjectInventory,
): readonly ProjectEnvironment[] {
	const configured = new Set(configuredEnvironments(inventory.config));
	const previewNames = new Set(
		inventory.previews.map((preview) => preview.name),
	);
	const names = new Set<string>([
		...configured,
		// A preview's receipt is the preview's, even one left without its record.
		...inventory.receipts
			.filter((receipt) => receipt.target.kind === "environment")
			.map((receipt) => receipt.stage),
		...inventory.instances
			.filter((instance) => instance.owner.kind === "environment")
			.map(instanceStage),
		...inventory.jobs
			.filter((job) => job.owner.kind === "environment")
			.map((job) => job.owner.name),
		...inventory.previews.map((preview) => preview.environment),
		// A deploy that did not complete may have put an application up there.
		...inventory.footprints
			.filter((footprint) => footprint.target.kind === "environment")
			.map((footprint) => footprint.target.name),
	]);
	return (
		[...names]
			// Configured ones first, in the document's order, then the rest as found.
			.filter((name) => configured.has(name) || !previewNames.has(name))
			.map((name) => ({
				name,
				configured: configured.has(name),
				deployed: inventory.receipts.some((receipt) => receipt.stage === name),
				resources: instancesOf(inventory.instances, {
					kind: "environment",
					name,
				}).length,
				jobs: inventory.jobs.filter(
					(job) => job.owner.kind === "environment" && job.owner.name === name,
				).length,
				previews: inventory.previews.filter(
					(preview) => preview.environment === name,
				).length,
			}))
	);
}

/** What still holds an environment, so its configuration cannot be removed. Empty when it can. */
export function environmentRemovalProblems(
	inventory: ProjectInventory,
	environment: string,
): readonly string[] {
	const problems: string[] = [];
	if (inventory.receipts.some((receipt) => receipt.stage === environment))
		problems.push(`${environment} has a deployed application.`);
	// What a deploy that did not complete may have put up there, or in a preview of it with no record left
	// (one with its record is counted below, as a preview); the newest attempt of each speaks for it.
	const attempted = new Map<string, DeploymentFootprint>();
	for (const footprint of [...inventory.footprints].sort((a, b) =>
		a.at.localeCompare(b.at),
	))
		if (
			targetEnvironment(footprint.target) === environment &&
			!inventory.previews.some(
				(preview) => preview.name === targetStage(footprint.target),
			)
		)
			attempted.set(targetStage(footprint.target), footprint);
	for (const footprint of attempted.values())
		problems.push(unresolvedAttemptProblem(footprint));
	const held = instancesOf(inventory.instances, {
		kind: "environment",
		name: environment,
	});
	if (held.length > 0)
		problems.push(
			`${environment} holds ${held.map((instance) => `${instance.kind} ${instance.name}`).join(", ")}.`,
		);
	const previews = inventory.previews.filter(
		(preview) => preview.environment === environment,
	);
	if (previews.length > 0)
		problems.push(
			`${environment} has preview(s) ${previews.map((preview) => preview.name).join(", ")}.`,
		);
	const jobs = inventory.jobs.filter(
		(job) => targetEnvironment(job.owner) === environment,
	);
	if (jobs.length > 0)
		problems.push(
			`Resource work is in flight for ${jobs.map((job) => `${job.name} in ${targetLabel(job.owner)}`).join(", ")}.`,
		);
	// Any deploy of the project may be the one that deploys it, or a preview of it.
	if (inventory.runs.length > 0)
		problems.push(`${inventory.project} has deploys queued or running.`);
	return problems;
}

/** What a project still owns, so it cannot be removed. Empty when it can. */
export function projectRemovalProblems(
	inventory: ProjectInventory,
): readonly string[] {
	const problems: string[] = [];
	const environments = environmentsOf(inventory);
	if (environments.length > 0)
		problems.push(
			`Environment(s) ${environments.map((environment) => environment.name).join(", ")} still exist.`,
		);
	for (const environment of environments)
		problems.push(...environmentRemovalProblems(inventory, environment.name));
	// Instances under a name no environment covers: a preview's left without its record.
	const placed = new Set(environments.map((environment) => environment.name));
	const stray = inventory.instances.filter(
		(instance) =>
			!placed.has(instanceStage(instance)) &&
			!inventory.previews.some(
				(preview) => preview.name === instanceStage(instance),
			),
	);
	if (stray.length > 0)
		problems.push(
			`It holds ${stray.map((instance) => `${instance.kind} ${instance.name} in ${instanceStage(instance)}`).join(", ")}.`,
		);
	// A preview's attempt whose base is no environment any more, and whose record is gone.
	for (const footprint of inventory.footprints)
		if (!placed.has(targetEnvironment(footprint.target)))
			problems.push(unresolvedAttemptProblem(footprint));
	if (inventory.inspections.length > 0)
		problems.push("Its requirements are being read.");
	if (inventory.runs.length > 0 && environments.length === 0)
		problems.push(`${inventory.project} has deploys queued or running.`);
	return [...new Set(problems)];
}

/** Whether a project owns anything at all: what makes a project exist without its record. */
export function ownsAnything(inventory: ProjectInventory): boolean {
	return (
		environmentsOf(inventory).length > 0 ||
		inventory.previews.length > 0 ||
		inventory.instances.length > 0 ||
		inventory.footprints.length > 0 ||
		inventory.jobs.length > 0 ||
		inventory.runs.length > 0
	);
}

/**
 * Why the workspace connection `id` cannot be removed now: the one rule,
 * which removing a connection (`disconnect`) and tearing down a linked AWS
 * account (`teardownAws`) both ask. The control plane's
 * `connectionRemovalProblems`, which the CLI asks too, reads the records
 * (instances and configured environments whose specs resolve to it, and
 * for `github` every project with a repository) and the console's queues
 * as stored (resource jobs creating through it, deploys queued or running
 * with it). The console adds what only it knows: each preview whose
 * removal would run with retained frozen settings (`removalInputs`) that
 * name it for the preview's base, which removing the connection would
 * leave removable only by hand. Inputs retained only for rollback do not
 * count: a rollback whose settings name a connection that no longer
 * exists fails before anything changes, as any deploy does. Empty when
 * nothing depends on it.
 */
export async function connectionRemovalProblems(
	id: string,
): Promise<readonly string[]> {
	const [{ listRuns }, { removalInputs }] = await Promise.all([
		import("../deploys/runs.ts"),
		import("../pulls/removal.ts"),
	]);
	const [problems, holders, runs] = await Promise.all([
		sharedConnectionProblems(hostPort, id),
		connectionHolders(hostPort),
		listRuns(),
	]);
	const removals: string[] = [];
	for (const holder of holders)
		for (const preview of await hostPort.records.listPreviews(holder.project)) {
			const removal = removalInputs(runs, holder.project, preview);
			if (
				removal &&
				documentSpecs(removal.config).some(
					(use) =>
						use.environment === preview.environment &&
						specConnection(use.spec) === id,
				)
			)
				removals.push(
					`${holder.project}: preview ${preview.name} would be removed with settings that use ${id}. Remove the preview first.`,
				);
		}
	return [...new Set([...problems, ...removals])];
}
