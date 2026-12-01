import { mkdirSync, rmSync } from "node:fs";
import {
	accessOf,
	claimToStart,
	type DatabaseAccess,
	type DeploymentPlan,
	deleteIfClaimed,
	type EnvironmentInstanceRef,
	EXTERNAL_PROVIDER,
	type ExternalInstance,
	environmentNameProblem,
	externalRecord,
	filedAt,
	forgetExternalResource,
	forksOn,
	type Host,
	inState,
	instanceStage,
	type ManagedInstance,
	NO_TAKE_OVER,
	newClaim,
	type OperationClaim,
	ownerProblem,
	type PreviewData,
	type PreviewResourceUse,
	type Provider,
	type ProviderSpec,
	placedOn,
	previewBaseProblem,
	publishGeneration,
	putIfClaimed,
	type ResourceAccess,
	type ResourceBindings,
	type ResourceInstanceRef,
	type ResourceKind,
	type ResourceRecord,
	readCommittedAccess,
	readPlacement,
	removeAccessOf,
	resourceNameProblem,
	retireAccess,
	retries,
	type StageShape,
	SupersededError,
	sameProviderSpec,
	sealAccessGeneration,
	sweepAccessGenerations,
	type TakeOver,
	type Target,
	targetLabel,
	targetStage,
	workedOnElsewhere,
} from "telos/platform";
import {
	answers,
	type BindingResolution,
	type ReadyRecord,
	resolutionProblem,
	resolveBindings,
	resumableByDeploy,
} from "./bindings.ts";
import { stageDirectory } from "./local-host.ts";
import { instanceDeletionProblems } from "./ownership.ts";
import { groupTag } from "./program.ts";
import { openStack } from "./stack.ts";

/** Where an instance keeps its Pulumi state and work files, as a stage-like key no environment name can equal. */
export function resourceKey(target: ResourceInstanceRef): string {
	return `_resources/${instanceStage(target)}/${target.kind}.${target.name}`;
}

/** The name of an instance's own Pulumi stack within the project. */
export function resourceStack(target: ResourceInstanceRef): string {
	return `${instanceStage(target)}.${target.kind}.${target.name}`;
}

/** What realizing one instance needs, and what it must answer with. */
export type ResourceRun = {
	readonly root: string;
	readonly host: Host;
	readonly project: string;
	/** Only an instance Telos makes is realized: an external database is recorded, never run. */
	readonly instance: ManagedInstance;
	readonly provider: Provider;
	readonly secrets: Readonly<Record<string, string>>;
	/** For a fork: the instance it branches from. */
	readonly base?: ResourceRecord;
	readonly log: (message: string) => void;
};

export type ResourceResult = {
	readonly access: ResourceAccess;
	readonly details: Readonly<Record<string, string>>;
};

/** How instances are created and removed. Pulumi by default; tests supply their own. */
export type ResourceRunner = {
	up(run: ResourceRun): Promise<ResourceResult>;
	destroy(run: ResourceRun): Promise<void>;
};

/** The plan a provider sees when it realizes one database on its own. */
function instancePlan(project: string, instance: ManagedInstance) {
	return {
		version: 1,
		application: project,
		stage: instanceStage(instance),
		catalogFingerprint: "",
		runtimes: [],
		databases:
			instance.kind === "database"
				? [{ name: instance.name, migrations: "" }]
				: [],
		...(instance.kind === "bucket"
			? { buckets: [{ name: instance.name }] }
			: {}),
		...(instance.kind === "cache" ? { caches: [{ name: instance.name }] } : {}),
		secrets: [],
		webApps: [],
	} satisfies DeploymentPlan;
}

function secretReader(
	secrets: Readonly<Record<string, string>>,
	instance: ManagedInstance,
): (name: string) => string {
	return (name) => {
		const value = secrets[name];
		if (value === undefined)
			throw new Error(
				`Secret "${name}" is not set, and ${instance.kind} ${instance.name} needs it.`,
			);
		return value;
	};
}

/**
 * The Pulumi program of one instance: its provider realizes a single
 * database, named apart from every other resource of the environment, and
 * the stack's outputs carry what the application will connect with.
 */
export function resourceProgram(
	run: ResourceRun,
	directory: string,
): () => Promise<Record<string, unknown>> {
	return async () => {
		const pulumiSdk = await import("@pulumi/pulumi");
		const { instance, provider } = run;
		if (!provider.realize)
			throw new Error(
				`Provider "${provider.name}" cannot create a ${instance.kind} on its own.`,
			);
		const realized = await provider.realize({
			root: run.root,
			stage: instanceStage(instance),
			resourceOwnerKind: instance.owner.kind,
			kind: instance.kind,
			plan: instancePlan(run.project, instance),
			// Each instance is its own provider-side unit, so two databases of one environment never share a name.
			group: groupTag([instance.name]),
			buildDirectory: directory,
			stageDirectory: directory,
			secrets: run.secrets,
			readSecret: secretReader(run.secrets, instance),
			realized: { databases: {}, runtimes: {} },
			dependsOn: [],
			log: run.log,
			// Providers that fork read the instance's recorded details: ids, regions.
			...(run.base && instance.forkOf
				? {
						fork: {
							from: instance.forkOf,
							details: run.base.details ?? {},
							sourceIsFork: run.base.forkOf !== undefined,
							// What it was created with, when it exists: bringing it in line never asks for another copy.
							...(instance.details ? { recorded: instance.details } : {}),
						},
					}
				: {}),
		});
		if (instance.kind !== "database") {
			const access = (
				instance.kind === "bucket" ? realized.buckets : realized.caches
			)?.[instance.name];
			if (!access)
				throw new Error(
					`Provider "${provider.name}" returned no access for ${instance.kind} ${instance.name}.`,
				);
			return {
				access: pulumiSdk.secret<ResourceAccess>(access),
				details: pulumiSdk.output(realized.details ?? {}),
			};
		}
		const binding = realized.databases?.[instance.name];
		if (!binding)
			throw new Error(
				`Provider "${provider.name}" realized database "${instance.name}" without returning its URL.`,
			);
		return {
			url: pulumiSdk.secret(binding.url),
			directUrl: pulumiSdk.secret(binding.directUrl ?? binding.url),
			details: pulumiSdk.output(realized.details ?? {}),
		};
	};
}

async function openResourceStack(run: ResourceRun) {
	const key = resourceKey(run.instance);
	const directory = stageDirectory(run.root, key);
	mkdirSync(directory, { recursive: true });
	const stack = await openStack({
		project: run.project,
		stage: resourceStack(run.instance),
		stageDirectory: directory,
		state: await run.host.state(run.project, key),
		program: resourceProgram(run, directory),
		log: run.log,
	});
	return { stack, directory };
}

/** Instances as their own Pulumi stacks, state kept by the host beside the project's other stacks. */
export const pulumiRunner: ResourceRunner = {
	async up(run) {
		if (run.provider.managedResource)
			return run.provider.managedResource.up({
				project: run.project,
				instance: run.instance,
				readSecret: secretReader(run.secrets, run.instance),
			});
		const { stack } = await openResourceStack(run);
		const result = await stack.up({
			onOutput: (line) => run.log(line.trimEnd()),
		});
		const text = (name: string): string | undefined => {
			const value = result.outputs[name]?.value;
			return typeof value === "string" ? value : undefined;
		};
		const url = text("url");
		if (!url && run.instance.kind === "database")
			throw new Error(
				`${run.instance.kind} ${run.instance.name} was created without a URL.`,
			);
		const directUrl = text("directUrl");
		const raw = result.outputs.details?.value;
		const details: Record<string, string> = {};
		if (raw && typeof raw === "object")
			// A detail a provider left unset is not recorded as the text "undefined".
			for (const [key, value] of Object.entries(raw as object))
				if (value !== undefined && value !== null) details[key] = String(value);
		return {
			access:
				run.instance.kind === "database"
					? {
							url: url as string,
							...(directUrl && directUrl !== url ? { directUrl } : {}),
						}
					: (result.outputs.access?.value as ResourceAccess),
			details,
		};
	},
	async destroy(run) {
		if (run.provider.managedResource)
			return run.provider.managedResource.destroy({
				project: run.project,
				instance: run.instance,
				readSecret: secretReader(run.secrets, run.instance),
			});
		const { stack, directory } = await openResourceStack(run);
		await stack.destroy({ onOutput: (line) => run.log(line.trimEnd()) });
		await stack.workspace.removeStack(resourceStack(run.instance));
		rmSync(directory, { recursive: true, force: true });
		// The stack is gone for good; its history would otherwise stay with the host forever.
		await run.host.forgetState?.(run.project, resourceKey(run.instance));
	},
};

/** The secrets a provider asks for to realize one instance, read as that environment would read them. */
async function providerSecrets(
	host: Host,
	project: string,
	instance: ManagedInstance,
	provider: Provider,
	read: SecretLookup,
	required: boolean,
): Promise<Readonly<Record<string, string>>> {
	const shape: StageShape = instancePlan(project, instance);
	const names = provider.requiredSecrets?.(shape) ?? [];
	const values: Record<string, string> = {};
	const missing: string[] = [];
	for (const name of names) {
		const value =
			(await read(host, project, instance.owner, name)) ??
			(instance.forkOf
				? await read(host, project, instance.forkOf.owner, name)
				: instance.owner.kind === "preview"
					? await read(
							host,
							project,
							{ kind: "environment", name: instance.owner.environment },
							name,
						)
					: undefined);
		if (value === undefined) missing.push(name);
		else values[name] = value;
	}
	if (required && missing.length > 0)
		throw new Error(
			`${instance.kind} ${instance.name} needs secret(s) ${missing.join(", ")}. Connect the provider under Workspace, Providers, or set each with: telos secret set --env ${instanceStage(instance)} <Name>.`,
		);
	return values;
}

/** Reads one secret as an environment or preview reads it: its own, its base's (for a preview), a connection's, or the workspace's shared value. */
export type SecretLookup = (
	host: Host,
	project: string,
	target: Target,
	name: string,
) => Promise<string | undefined>;

/**
 * Who an operation on an instance is, and what it may take over (see
 * `OperationClaim`). A fresh claim made by hand and no takeover by default.
 */
export type ClaimOptions = {
	/** This operation's claim: a console job's id when run by one, so a job run again resumes its own work. */
	readonly claim?: OperationClaim;
	/** What other work in flight this operation may take over; nothing by default. */
	readonly takeOver?: TakeOver;
};

/**
 * What a deploy may take over on the instances it provisions or removes (a
 * preview's own): only work an earlier deploy left in flight, as
 * `resumableByDeploy` says, which is also what `resolveBindings` resolves
 * as `to-resume`. A job's and the CLI's by hand are not taken over.
 */
export const DEPLOY_TAKE_OVER: TakeOver = {
	allows: resumableByDeploy,
	how: "Wait for it to finish, or, if it has stopped, take it over with telos resource ... --take-over.",
};

export type ProvisionOptions = ClaimOptions & {
	readonly root: string;
	readonly host: Host;
	readonly project: string;
	/** Who owns the instance: an environment, or a preview of one. */
	readonly target: Target;
	readonly kind: ResourceKind;
	readonly name: string;
	/** Where it lives, as data, kept on the record. */
	readonly spec: ProviderSpec;
	/** The provider `spec` names, ready to realize. */
	readonly provider: Provider;
	readonly readSecret: SecretLookup;
	/**
	 * Fork this instance, an environment's of the same resource, instead of
	 * starting empty: another environment's for an environment, the base's
	 * for a preview. It decides only the data the instance starts with; how
	 * long it lasts follows from `target` (`removedWithOwner`).
	 */
	readonly forkOf?: EnvironmentInstanceRef;
	readonly runner?: ResourceRunner;
	readonly now?: () => Date;
	readonly log?: (message: string) => void;
};

/**
 * Create an instance of a resource, or bring an existing one back in line
 * with its record. Secrets are read first, so a refusal there writes
 * nothing. The record is then written, claiming the instance
 * (`OperationClaim`), before anything is created, so a failure stays
 * visible and a retry resumes. The access is sealed as a new generation
 * before the ready record naming it is published. Moving an instance to
 * another provider is refused: that is a new instance, not a setting.
 */
export async function provisionResource(
	options: ProvisionOptions,
): Promise<ManagedInstance> {
	const { host, project, target, kind, name, spec, provider } = options;
	const stage = targetStage(target);
	const now = options.now ?? (() => new Date());
	const log = options.log ?? (() => undefined);
	const runner = options.runner ?? pulumiRunner;
	const problem = resourceNameProblem(name);
	if (problem) throw new Error(problem);
	if (placedOn(spec, EXTERNAL_PROVIDER))
		throw new Error(
			`${kind} ${name} is an external database; Telos records its access (its connection URL) and does not create it.`,
		);
	if (!provider.supports.includes(kind))
		throw new Error(
			`Provider "${provider.name}" cannot create a ${kind} (it supports ${provider.supports.join(", ") || "nothing"}).`,
		);
	const existing = await host.records.getResource(project, stage, kind, name);
	// Creating an environment's instance under a preview's name is refused; finishing one on record is not.
	if (target.kind === "environment" && !existing) {
		const reserved = environmentNameProblem(
			stage,
			await host.records.listPreviews(project),
		);
		if (reserved) throw new Error(reserved);
	}
	const foreign = existing && ownerProblem(existing, target);
	if (foreign) throw new Error(foreign);
	// Equal in any option order: writing the options in another order moves nothing. An external database on
	// record is never on `spec`, which the guard above keeps off the external provider.
	if (
		existing &&
		(existing.source !== "telos" || !sameProviderSpec(existing.provider, spec))
	)
		throw new Error(
			`${kind} ${name} already exists in ${targetLabel(target)} on ${readPlacement(existing.provider)?.provider ?? "another provider"}. Moving it is a new resource: create one under another name, or delete this one first.`,
		);
	if (existing?.status === "destroying")
		throw new Error(
			`${kind} ${name} in ${stage} is being deleted. Retry deletion in Telos Console to finish, then create it.`,
		);
	// Its removal failed, so it may be partly gone: it is removed again, never made again.
	if (existing && retries(existing).remove)
		throw new Error(
			`Removing ${kind} ${name} in ${stage} failed, so it may be partly gone. Retry deletion in Telos Console before creating it.`,
		);
	const requested = options.forkOf;
	if (requested && kind !== "database")
		throw new Error(
			`${kind} ${name} cannot be forked. Create an empty instance instead.`,
		);
	if (requested && (requested.kind !== kind || requested.name !== name))
		throw new Error(
			`${kind} ${name} can only be forked from another instance of ${kind} ${name}.`,
		);
	// Only a provider that forks copies anything: elsewhere a fork starts empty and names no source.
	const copies = kind === "database" && forksOn(spec, kind);
	if (requested && targetStage(requested.owner) === stage)
		throw new Error(
			`${kind} ${name} in ${stage} cannot be forked from itself.`,
		);
	// Where an instance's data came from is fixed when it is first recorded: the physical copy depends on it.
	if (existing) {
		const lineage = lineageProblem(
			{ kind, name, owner: target },
			existing.forkOf,
			copies ? requested : undefined,
		);
		if (lineage) throw new Error(lineage);
	}
	const forkOf = existing ? existing.forkOf : copies ? requested : undefined;
	if (requested && !copies)
		log(
			`${kind} ${name}: ${readPlacement(spec)?.provider ?? "this provider"} cannot fork a ${kind}, so it starts empty and is not recorded as a fork of ${targetStage(requested.owner)}.`,
		);
	const base = forkOf
		? await forkSource(host, project, target, forkOf)
		: undefined;
	const claim = await claimToStart(
		{ kind, name, owner: target },
		existing,
		options.claim ?? newClaim("cli", undefined, now()),
		options.takeOver ?? NO_TAKE_OVER,
	);
	if (claim.tookOver)
		log(
			`${kind} ${name}: taking over work in flight (${claim.tookOver}) as ${claim.id}`,
		);
	const started = now().toISOString();
	const {
		owner: _owner,
		forkOf: _forkOf,
		...kept
	} = existing ? inState(existing, { status: "provisioning", claim }) : {};
	const provisioning: ManagedInstance = {
		...kept,
		source: "telos",
		kind,
		name,
		owner: target,
		provider: spec,
		status: "provisioning",
		claim,
		createdAt: existing?.createdAt ?? started,
		...(!existing && kind === "cache"
			? { provisionId: crypto.randomUUID() }
			: {}),
		updatedAt: started,
		...(forkOf ? { forkOf } : {}),
	};
	// Everything that can fail without touching the provider is read before the claiming write
	// (the provider, its connection and placement, by the caller; its secrets here), so a
	// refusal there changes nothing: a ready instance stays ready, and bound.
	const secrets = await providerSecrets(
		host,
		project,
		provisioning,
		provider,
		options.readSecret,
		true,
	);
	if (
		!(await host.records.putResourceIfUnchanged(
			project,
			provisioning,
			existing,
		))
	)
		throw new Error(workedOnElsewhere(provisioning));
	const instance = provisioning;
	let result: ResourceResult;
	try {
		result = await runner.up({
			root: options.root,
			host,
			project,
			instance,
			provider,
			secrets,
			...(base ? { base } : {}),
			log,
		});
	} catch (error) {
		await failProvision(host, project, instance, claim, error, now);
		throw error;
	}
	// Sealed first, as a generation of its own; the record naming it is what publishes it.
	let generation: string;
	try {
		generation = await sealAccessGeneration(
			host,
			project,
			instance,
			result.access,
			now(),
		);
	} catch (error) {
		await failProvision(host, project, instance, claim, error, now);
		throw error;
	}
	const ready: ManagedInstance = {
		...inState(instance, { status: "ready", generation }),
		source: "telos",
		updatedAt: now().toISOString(),
		details: result.details,
	};
	// Lost, its generation goes; unknown, it is kept (`publishGeneration`), and swept once no record names it.
	if (
		!(await publishGeneration(host, project, { ...ready, generation }, () =>
			putIfClaimed(host, project, ready, claim),
		))
	)
		throw new SupersededError(ready, claim);
	// The previous record's access is no longer named.
	await retireAccess(host, project, existing, ready);
	await sweepAccessGenerations(host, project, now(), ready).catch(
		() => undefined,
	);
	return ready;
}

/**
 * The owner a console resource job works on (`ConsoleResourceJob`),
 * checked against the records rather than classified again. Refused when
 * the stage is not the owner's, a preview's record names another base, or
 * an instance on record there belongs to another owner (`ownerProblem`).
 */
export async function confirmResourceOwner(
	host: Host,
	project: string,
	stage: string,
	ref: ResourceInstanceRef,
): Promise<Target> {
	const { owner } = ref;
	if (targetStage(owner) !== stage)
		throw new Error(
			`This resource job is for ${ref.kind} ${ref.name} in ${owner.kind === "preview" ? targetLabel(owner) : `environment ${owner.name}`}, not stage "${stage}".`,
		);
	if (owner.kind === "preview") {
		const problem = previewBaseProblem(
			owner,
			await host.records.getPreview(project, stage),
			"console",
		);
		if (problem) throw new Error(problem);
	}
	const existing = await host.records.getResource(
		project,
		stage,
		ref.kind,
		ref.name,
	);
	const foreign = existing && ownerProblem(existing, owner);
	if (foreign)
		throw new Error(
			`${foreign} This resource job was requested for ${owner.kind === "preview" ? targetLabel(owner) : `environment ${owner.name}`}, so it changes nothing.`,
		);
	return owner;
}

/**
 * Why an instance on record cannot be provisioned with `requested` as its
 * source, or undefined when it can: no source asked (the recorded one is
 * kept), or the one it was made from. Another source, or a source for an
 * instance that started empty, would describe a copy that never happened,
 * and lift the deletion protection of the instance it really depends on.
 */
export function lineageProblem(
	ref: ResourceInstanceRef,
	recorded: EnvironmentInstanceRef | undefined,
	requested: EnvironmentInstanceRef | undefined,
): string | undefined {
	if (!requested) return undefined;
	if (recorded && filedAt(recorded, requested)) return undefined;
	const where = targetStage(ref.owner);
	const was = recorded
		? `was forked from ${targetStage(recorded.owner)}`
		: "started empty";
	return `${ref.kind} ${ref.name} in ${where} ${was}, and where an instance's data came from cannot change. To fork it from ${targetStage(requested.owner)}, delete and recreate it in Telos Console.`;
}

/** Record a provision's failure, while it still holds its claim; when it does not, say it was superseded instead. */
async function failProvision(
	host: Host,
	project: string,
	instance: ManagedInstance,
	claim: OperationClaim,
	error: unknown,
	now: () => Date,
): Promise<void> {
	const failed: ManagedInstance = {
		...inState(instance, {
			status: "failed",
			during: "provision",
			error: failureSummary(error),
		}),
		updatedAt: now().toISOString(),
	};
	if (!(await putIfClaimed(host, project, failed, claim)))
		throw new SupersededError(instance, claim, error);
}

/**
 * The record a fork is made from, checked against what is on file: an
 * environment's ready instance of the same resource (for a preview, its
 * base's). Only an environment's instance is forked from;
 * `instanceDeletionProblems` relies on that.
 */
async function forkSource(
	host: Host,
	project: string,
	target: Target,
	forkOf: EnvironmentInstanceRef,
): Promise<ResourceRecord> {
	const from = targetStage(forkOf.owner);
	const what = `${forkOf.kind} ${forkOf.name}`;
	if (from === targetStage(target))
		throw new Error(`${what} in ${from} cannot be forked from itself.`);
	if (target.kind === "preview" && from !== target.environment)
		throw new Error(
			`${what} in ${targetLabel(target)} can only be forked from ${target.environment}, its base, not ${from}.`,
		);
	const base = await host.records.getResource(
		project,
		from,
		forkOf.kind,
		forkOf.name,
	);
	if (!base || base.status !== "ready")
		throw new Error(
			`${what} cannot be forked from ${from}: it has no ready instance there.`,
		);
	if (base.owner.kind !== "environment")
		throw new Error(
			`${what} cannot be forked from ${from}: that is ${targetLabel(base.owner)}, and only an environment's instance is forked from.`,
		);
	return base;
}

/**
 * What went wrong, in the provider's own words. A failed Pulumi run reports
 * its command line and whole output; the lines that say why are the ones
 * marked as errors, and those are what a person needs on a page.
 */
export function failureSummary(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const reasons = [
		...new Set(
			message
				.split("\n")
				.map((line) =>
					/(?:^|\s)(?:error|Error):\s*(.+)$/u.exec(line)?.[1]?.trim(),
				)
				.filter((reason): reason is string => Boolean(reason))
				// The run's own bookkeeping, not a cause.
				.filter(
					(reason) =>
						!/^(update failed|an unhandled error occurred|Command failed with exit code)/iu.test(
							reason,
						),
				),
		),
	];
	const summary = reasons.length > 0 ? reasons.slice(0, 3).join(" ") : message;
	return summary.length > 600 ? `${summary.slice(0, 600)}…` : summary;
}

export type DestroyResourceOptions = ClaimOptions & {
	readonly root: string;
	readonly host: Host;
	readonly project: string;
	/** Who owns the instance: an environment, or a preview of one. */
	readonly target: Target;
	readonly kind: ResourceKind;
	readonly name: string;
	readonly provider: Provider;
	readonly readSecret: SecretLookup;
	/** Set when the environment or preview that used it is itself being removed, so its own receipt does not hold the instance. */
	readonly withEnvironment?: boolean;
	readonly runner?: ResourceRunner;
	readonly now?: () => Date;
	readonly log?: (message: string) => void;
};

/**
 * Remove an instance Telos made, and its data. Refused for every reason
 * `instanceDeletionProblems` gives, and while another operation has it in
 * flight unless `takeOver` allows; its own removal cut short is resumed.
 * Its first write claims the instance (`OperationClaim`). Only the access
 * the deleted record named is removed. An external database is forgotten
 * instead (`forgetResource`).
 */
export async function destroyResource(
	options: DestroyResourceOptions,
): Promise<ManagedInstance> {
	const { host, project, target, kind, name, provider } = options;
	const stage = targetStage(target);
	const now = options.now ?? (() => new Date());
	const log = options.log ?? (() => undefined);
	const runner = options.runner ?? pulumiRunner;
	const record = await host.records.getResource(project, stage, kind, name);
	if (!record) throw new Error(`There is no ${kind} ${name} in ${stage}.`);
	const problems = await instanceDeletionProblems(
		host,
		project,
		{ kind, name, owner: target },
		options.withEnvironment ? { with: target } : {},
	);
	if (problems.length > 0) throw new Error(problems.join("\n"));
	if (record.source !== "telos")
		throw new Error(
			`${kind} ${name} in ${stage} is an external database: Telos never created it, so it is forgotten (its record and access), not destroyed.`,
		);
	// No problems means the record on file is `target`'s.
	const instance: ManagedInstance = record;
	const claim = await claimToStart(
		{ kind, name, owner: target },
		instance,
		options.claim ?? newClaim("cli", undefined, now()),
		options.takeOver ?? NO_TAKE_OVER,
	);
	if (claim.tookOver)
		log(
			`${kind} ${name}: taking over work in flight (${claim.tookOver}) as ${claim.id}`,
		);
	const destroying: ManagedInstance = {
		...inState(instance, { status: "destroying", claim }),
		updatedAt: now().toISOString(),
	};
	// Claims the instance: refused when it changed since it was read, such as by a provision that started meanwhile.
	if (!(await host.records.putResourceIfUnchanged(project, destroying, record)))
		throw new Error(workedOnElsewhere(destroying));
	try {
		const secrets = await providerSecrets(
			host,
			project,
			destroying,
			provider,
			options.readSecret,
			false,
		);
		const base = instance.forkOf
			? await host.records.getResource(
					project,
					targetStage(instance.forkOf.owner),
					kind,
					name,
				)
			: undefined;
		await runner.destroy({
			root: options.root,
			host,
			project,
			instance: destroying,
			provider,
			secrets,
			...(base ? { base } : {}),
			log,
		});
	} catch (error) {
		const failed: ManagedInstance = {
			...inState(destroying, {
				status: "failed",
				during: "destroy",
				error: failureSummary(error),
			}),
			updatedAt: now().toISOString(),
		};
		if (!(await putIfClaimed(host, project, failed, claim)))
			throw new SupersededError(destroying, claim, error);
		throw error;
	}
	const deleted = await deleteIfClaimed(host, project, destroying, claim);
	if (!deleted) throw new SupersededError(destroying, claim);
	// Only the access the deleted record was committed with: a newer record's is its own.
	await removeAccessOf(host, project, deleted);
	return instance;
}

export type ForgetResourceOptions = {
	readonly host: Host;
	readonly project: string;
	/** Who owns it: an environment. */
	readonly target: Target;
	readonly kind: ResourceKind;
	readonly name: string;
	/** Set when the environment or preview that used it is itself being removed, so its own receipt does not hold it. */
	readonly withEnvironment?: boolean;
	readonly log?: (message: string) => void;
};

/**
 * Forget an external database (`forgetExternalResource`), refused for every
 * reason `instanceDeletionProblems` gives and unless `target` owns one.
 */
export async function forgetResource(
	options: ForgetResourceOptions,
): Promise<ExternalInstance> {
	const { host, project, target, kind, name } = options;
	const ref: ResourceInstanceRef = { kind, name, owner: target };
	const problems = await instanceDeletionProblems(
		host,
		project,
		ref,
		options.withEnvironment ? { with: target } : {},
	);
	if (problems.length > 0) throw new Error(problems.join("\n"));
	// Telos never created it, so there is nothing to tear down: only its record and access go.
	const forgotten = await forgetExternalResource(
		host,
		project,
		await externalRecord(host, project, ref),
	);
	options.log?.(`${kind} ${name}: forgotten; the database itself is untouched`);
	return forgotten;
}

/** One declared binding with the resource that answers it. */
export type BoundResource<Access extends ResourceAccess = ResourceAccess> = {
	/** The name the application declares. */
	readonly declared: string;
	readonly resource: string;
	/** The answering record, which is ready (`ReadyRecord`). */
	readonly instance: ReadyRecord;
	/** Whose instance answered: the stage's own, or (for a preview that shares it) its base's. Recorded on the receipt. */
	readonly answeredBy: ResourceInstanceRef;
	/** The access sealed for the answering instance: what the application is given. */
	readonly access: Access;
};

export type BoundDatabase = BoundResource<DatabaseAccess>;

export const isBoundDatabase = (
	binding: BoundResource,
): binding is BoundDatabase => !("kind" in binding.access);

/** A declared name with nothing usable behind it, and why: as `resolveBindings` says, or an answering instance whose access the workspace does not hold. */
export type Unbound =
	| Exclude<
			BindingResolution,
			{ readonly status: "bound" | "shared" | "to-create" | "to-resume" }
	  >
	| {
			readonly declared: string;
			readonly resource: string;
			readonly status: "no-access";
			readonly instance: ResourceInstanceRef;
	  };

/** A preview's own instance its deploy makes, or finishes making: see `resolveBindings`. */
export type ToCreate = Extract<
	BindingResolution,
	{ readonly status: "to-create" | "to-resume" }
>;

/**
 * Read the sealed access of every name `resolved` answers. Nothing is
 * created here: names without one come back unbound, and a preview's
 * instances still to be made come back as `toCreate`.
 */
export async function accessBindings(
	host: Host,
	project: string,
	resolved: readonly BindingResolution[],
): Promise<{
	readonly bound: readonly BoundResource[];
	readonly toCreate: readonly ToCreate[];
	readonly unbound: readonly Unbound[];
}> {
	const bound: BoundResource[] = [];
	const toCreate: ToCreate[] = [];
	const unbound: Unbound[] = [];
	for (const resolution of resolved) {
		if (
			resolution.status === "to-create" ||
			resolution.status === "to-resume"
		) {
			toCreate.push(resolution);
			continue;
		}
		if (!answers(resolution)) {
			unbound.push(resolution);
			continue;
		}
		const { declared, resource, instance, record } = resolution;
		// The access the record was committed with; when it is gone, the record on file now and its own.
		const own = await accessOf(host, project, record);
		const committed = own
			? { record, access: own }
			: await readCommittedAccess(host, project, instance);
		if (
			!committed?.access ||
			committed.record.status !== "ready" ||
			ownerProblem(committed.record, instance.owner)
		)
			unbound.push({ declared, resource, status: "no-access", instance });
		else
			bound.push({
				declared,
				resource,
				instance: committed.record,
				answeredBy: instance,
				access: committed.access,
			});
	}
	return { bound, toCreate, unbound };
}

/**
 * Resolve every declared database to its bound instance and sealed access
 * (`resolveBindings`). Nothing is created or recorded here.
 */
export async function resolveResources(options: {
	readonly host: Host;
	readonly project: string;
	readonly target: Target;
	readonly bindings?: ResourceBindings;
	readonly declared: readonly string[];
	readonly kind?: ResourceKind;
	readonly rule?: (resource: string) => PreviewData | "share";
}): Promise<{
	readonly bound: readonly BoundResource[];
	readonly toCreate: readonly ToCreate[];
	readonly unbound: readonly Unbound[];
	readonly conflicts: readonly string[];
}> {
	const { host, project, target } = options;
	const instances = await host.records.listResources(project);
	const uses =
		target.kind === "preview" ? await recordedUses(host, project, target) : [];
	const resolved = resolveBindings({
		target,
		bindings: options.bindings,
		declared: options.declared,
		...(options.kind ? { kind: options.kind } : {}),
		instances,
		uses,
		...(options.rule ? { rule: options.rule } : {}),
	});
	return {
		...(await accessBindings(host, project, resolved.names)),
		conflicts: resolved.conflicts,
	};
}

export async function resolveDatabases(
	options: Omit<Parameters<typeof resolveResources>[0], "kind">,
) {
	const result = await resolveResources(options);
	return { ...result, bound: result.bound.filter(isBoundDatabase) };
}

/** A preview's recorded resource decisions; none without a record. */
export async function recordedUses(
	host: Host,
	project: string,
	target: Target,
): Promise<readonly PreviewResourceUse[]> {
	return (
		(await host.records.getPreview(project, targetStage(target)))?.resources ??
		[]
	);
}

/** What to tell someone whose deploy is blocked on unbound names. */
export function unboundMessage(
	stage: string,
	unbound: readonly Unbound[],
	kind: ResourceKind = "database",
): string {
	const lines = unbound.map((entry) =>
		entry.status === "no-access"
			? `${entry.declared === entry.resource ? `${kind} ${entry.declared}` : `${kind} ${entry.declared} (bound to ${entry.resource})`}: the workspace holds no sealed access${kind === "database" ? " (connection URL)" : ""} for it. Provision it again in Telos Console.`
			: (resolutionProblem(entry, stage) ?? ""),
	);
	return `Environment "${stage}" cannot deploy until every declared ${kind} has a resource:\n- ${lines.join("\n- ")}`;
}
