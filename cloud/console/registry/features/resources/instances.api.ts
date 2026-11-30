import { stripVTControlCharacters } from "node:util";
import {
	type BindingResolution,
	resolutionProblem,
} from "@telos/control-plane/bindings";
import { instanceDeletionProblems } from "@telos/control-plane/ownership";
import { api, fail, ok } from "telos/api";
import {
	accessDrift,
	boundResource,
	connectionReference,
	type DeployedAccess,
	databaseUrlProblem,
	EXTERNAL_PROVIDER,
	environmentNameProblem,
	filedAt,
	instanceStage,
	instancesOf,
	isResourceKind,
	KNOWN_PROVIDERS,
	listWords,
	ownerProblem,
	type ProviderSpec,
	type ResourceKind,
	type ResourceRecord,
	type ResourceState,
	readPlacement,
	removedWithOwner,
	resourceNameProblem,
	retries,
	stateOf,
	targetEnvironment,
	targetStage,
	usableConnection,
} from "telos/platform";
import { authorize } from "~registry/access/authorize.ts";
import { presentExecution, RECOVERY_NOTE } from "~registry/domain/execution.ts";
import { validName } from "~registry/domain/names.ts";
import { executor } from "~registry/ports/executor/executor.port.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import { probe } from "~registry/ports/probe/probe.port.ts";
import { readDocument } from "../config/documents.ts";
import { connections } from "../connections/store.ts";
import { listRuns } from "../deploys/store.ts";
import { jobWaitingFor, type WaitingFor } from "../deploys/waiting.ts";
import { projectTargets } from "../environments/target.ts";
import { project } from "../projects/projects.ts";
import { targetBindings } from "./bindings.ts";
import { declaredComponents } from "./declared.ts";
import {
	activeResourceJob,
	beingRemoved,
	didNothing,
	enqueueExternalJob,
	enqueueResourceJob,
	failResourceJobByOperator,
	jobEndable,
	listResourceJobs,
	type ResourceAction,
	type ResourceJob,
	type ResourceJobStatus,
} from "./jobs.ts";

/** A job as the browser sees it: no build internals beyond a link to its log. */
type JobView = {
	readonly id: string;
	readonly action: ResourceAction;
	readonly status: ResourceJobStatus;
	readonly createdAt: string;
	readonly startedAt?: string;
	readonly finishedAt?: string;
	/** Why it failed, or while it runs, why its start is being recovered. */
	readonly error?: string;
	readonly logsUrl?: string;
	/** What an operator may do to end it now (`failResourceJob`): cancel it, or force it to fail. */
	readonly endable?: "cancel" | "force";
	/** It failed having done nothing (cancelled before any build, say): its instance is as it was. */
	readonly didNothing?: true;
	/** While queued: what must end before it starts (`jobWaitingFor`). */
	readonly waitingFor?: WaitingFor;
};

const presentJob = (job: ResourceJob, waiting?: WaitingFor): JobView => {
	const { buildId: _buildId, ...state } = presentExecution(job, RECOVERY_NOTE);
	const endable = jobEndable(job);
	return {
		id: job.id,
		action: job.action,
		createdAt: job.createdAt,
		...state,
		...(endable ? { endable } : {}),
		...(didNothing(job) ? { didNothing: true as const } : {}),
		...(waiting ? { waitingFor: waiting } : {}),
	};
};

/** What a spec says about where an instance lives, without credentials. */
const placement = (spec: ProviderSpec | undefined) => {
	const placed = readPlacement(spec);
	return {
		provider: placed?.provider ?? "",
		region: placed?.region ?? "",
		connection: placed?.connection ?? "",
	};
};

/**
 * Where a resource on the page stands: its record's state, or `pending`
 * while a create is queued or running and has written no record yet. A
 * failure says whether creating or removing it failed (`during`).
 */
export type InstanceViewState = { readonly status: "pending" } | ResourceState;

/** One resource in one environment: its record, the work in flight on it, and which declared names use it. */
export type ResourceView = InstanceViewState & {
	readonly kind: ResourceRecord["kind"];
	readonly name: string;
	/** The stage it is filed under: the environment's name, or the preview's. */
	readonly stage: string;
	/** What can be tried again: a failed create is created again, a failed removal is removed again. */
	readonly retry: { readonly create: boolean; readonly remove: boolean };
	/** Whether it goes with its owner (a preview's), rather than staying until deleted (an environment's): `removedWithOwner`. */
	readonly removedWithOwner: boolean;
	readonly provider: string;
	readonly region: string;
	readonly connection: string;
	readonly createdAt: string;
	readonly updatedAt: string;
	/** The environment whose instance it was copied from, with its data. */
	readonly forkOf: string | null;
	readonly details: Readonly<Record<string, string>>;
	/** Names the application declares that this resource answers in this environment. */
	readonly boundAs: readonly string[];
	/** Whether the deployed application is using it right now. */
	readonly inUse: boolean;
	/**
	 * For one the deployed application's receipt names (`accessDrift`):
	 * whether it was given the access on record now (`current`), or one
	 * replaced since (`earlier`: a connection URL replaced, or the instance
	 * provisioned again), which it keeps using until it is deployed again,
	 * so what this record shows (its host, say) is not yet what the
	 * application reaches; `uncertain` while this record is not ready
	 * (provisioned again and failed, or in flight), so it cannot say what
	 * the application reaches.
	 * Null when no receipt here names it.
	 */
	readonly deployedAccess: DeployedAccess | null;
	/** The job in progress on it, or else the latest, finished. */
	readonly job: JobView | null;
	/** A job queued behind `job`, waiting for it to end: a delete asked for while it is being created. */
	readonly next: JobView | null;
};

/**
 * A declared database and what, if anything, answers it, as
 * `resolveBindings` says: `shared`, a preview uses another target's instance
 * (its base's) as its record says; `to-create`, a preview's own is made on
 * its deploy; `to-resume`, a preview's own a deploy started making and did
 * not finish, finished by its next deploy; `pending` and `failed`, the instance is being made or removed,
 * or creating it failed; `removal-failed`, removing it failed and it answers
 * nothing; `foreign` and `conflict`, see `problem`.
 */
export type BindingView = {
	readonly declared: string;
	readonly resource: string;
	/** Whether the binding is written down or falls back to the same name. */
	readonly explicit: boolean;
	readonly state:
		| "bound"
		| "shared"
		| "to-create"
		| "to-resume"
		| "missing"
		| "pending"
		| "failed"
		| "removal-failed"
		| "foreign"
		| "conflict";
	/** For a shared binding: the environment whose instance answers it. */
	readonly sharedFrom: string | null;
	/** What is wrong, in words, when it does not answer. */
	readonly problem: string | null;
	/**
	 * The resource the live deploy gave the application for this name; null
	 * when nothing is deployed here or the live deploy did not declare it.
	 * A binding whose `resource` differs waits on the next deploy.
	 */
	readonly deployed: string | null;
};

const bindingState = (binding: BindingResolution): BindingView["state"] => {
	switch (binding.status) {
		case "not-ready":
			return binding.state.status === "failed" ? "failed" : "pending";
		default:
			return binding.status;
	}
};

/** The newest job on the database `name`: jobs are stored newest first. */
const latestJob = (jobs: readonly ResourceJob[], name: string) =>
	jobs.find((job) => job.kind === "database" && job.name === name);

/**
 * The jobs a page shows on the database `name`: the one in progress (the
 * oldest in flight), or else the latest; and one queued behind it (a delete
 * waiting for its create to end).
 */
const jobsOf = (
	jobs: readonly ResourceJob[],
	name: string,
	present: (job: ResourceJob) => JobView,
) => {
	const active = jobs.filter(
		(job) =>
			job.kind === "database" &&
			job.name === name &&
			(job.status === "queued" || job.status === "running"),
	);
	const current = active.at(-1) ?? latestJob(jobs, name);
	const next = active.length > 1 ? active[0] : undefined;
	return {
		job: current ? present(current) : null,
		next: next ? present(next) : null,
	};
};

/**
 * A queued or just-started create, or an external database not yet
 * recorded, has no record: shown so the page does not look empty.
 * Recording one that failed leaves no record either: it shows until the
 * next attempt, saying why, with nothing to retry or remove. `mine` is
 * newest first.
 */
function pendingViews(
	mine: readonly ResourceJob[],
	shown: readonly ResourceView[],
	boundAs: (resource: string) => string[],
	present: (job: ResourceJob) => JobView,
): ResourceView[] {
	const pending: ResourceView[] = [];
	for (const job of mine) {
		if (job.action !== "create" && job.action !== "adopt") continue;
		const active = job.status === "queued" || job.status === "running";
		// Only the latest attempt on a name says how it stands.
		if (
			!active &&
			(job.action !== "adopt" ||
				job.status !== "failed" ||
				latestJob(mine, job.name) !== job)
		)
			continue;
		if ([...shown, ...pending].some((view) => view.name === job.name)) continue;
		pending.push({
			kind: job.kind,
			name: job.name,
			stage: targetStage(job.owner),
			...(active || job.status !== "failed"
				? { status: "pending" as const }
				: {
						status: "failed" as const,
						during: "provision" as const,
						error: job.error,
					}),
			retry: { create: false, remove: false },
			removedWithOwner: removedWithOwner(job),
			...(job.action === "create"
				? placement(job.provider)
				: { provider: EXTERNAL_PROVIDER, region: "", connection: "" }),
			createdAt: job.createdAt,
			updatedAt: job.createdAt,
			forkOf: null,
			details: {},
			boundAs: boundAs(job.name),
			inUse: false,
			deployedAccess: null,
			job: present(job),
			next: (() => {
				const behind = mine.find(
					(other) =>
						other !== job &&
						other.kind === job.kind &&
						other.name === job.name &&
						(other.status === "queued" || other.status === "running"),
				);
				return active && behind ? present(behind) : null;
			})(),
		});
	}
	return pending;
}

/**
 * The resources of one environment (or preview), the bindings of its
 * declared databases, and what is still unbound. A preview reads its base
 * environment's bindings.
 */
export const environmentInstances = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects/:project/environments/:environment/instances",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async (input: { readonly project: string; readonly environment: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const { inventory, target: resolve } = await projectTargets(input.project);
		const target = resolve(input.environment);
		const stage = targetStage(target);
		const all = inventory.instances;
		const [jobs, runs, document, receipts, declared] = await Promise.all([
			listResourceJobs(),
			listRuns(),
			readDocument(input.project),
			inventory.receipts,
			declaredComponents(input.project, target),
		]);
		const receipt = receipts.find((candidate) => candidate.stage === stage);
		const bindings = document.environments[targetEnvironment(target)]?.bindings;
		const names = [
			...new Set([
				...(declared?.databases ?? []),
				...(receipt?.databases ?? []).map((database) => database.name),
			]),
		];
		const instances = instancesOf(all, target);
		const mine = jobs.filter(
			(job) =>
				job.project === input.project && targetStage(job.owner) === stage,
		);
		// A queued job says what it waits for: a deploy, another job on the instance, or the worker.
		const present = (job: ResourceJob) =>
			presentJob(job, jobWaitingFor(job, jobs, runs));
		const boundAs = (resource: string) =>
			names.filter(
				(declared) =>
					boundResource(bindings, "database", declared) === resource,
			);
		const here = (resource: string) =>
			({ kind: "database", name: resource, owner: target }) as const;
		const inUse = (resource: string) =>
			(receipt?.databases ?? []).some(
				(database) =>
					database.instance !== undefined &&
					filedAt(database.instance, here(resource)),
			) ||
			// A deploy of it that did not complete may have handed it over.
			inventory.footprints.some(
				(footprint) =>
					targetStage(footprint.target) === stage &&
					footprint.instances.some((used) => filedAt(used, here(resource))),
			);
		// Whether the deployed application was given the access each record names now.
		const drift = receipt ? accessDrift(receipt, all) : [];
		const deployedAccess = (resource: string): DeployedAccess | null => {
			const answers = drift.filter((entry) =>
				filedAt(entry.instance, here(resource)),
			);
			if (answers.length === 0) return null;
			// The worst state any receipt entry answered by it is in.
			const order: readonly DeployedAccess[] = [
				"unknown",
				"uncertain",
				"earlier",
				"current",
			];
			return (
				order.find((state) =>
					answers.some((entry) => entry.access === state),
				) ?? "current"
			);
		};
		const views: ResourceView[] = instances.map((instance) => {
			return {
				kind: instance.kind,
				name: instance.name,
				stage: instanceStage(instance),
				...stateOf(instance),
				retry: retries(instance),
				removedWithOwner: removedWithOwner(instance),
				...placement(instance.provider),
				createdAt: instance.createdAt,
				updatedAt: instance.updatedAt,
				forkOf: instance.forkOf ? targetStage(instance.forkOf.owner) : null,
				details: instance.details ?? {},
				boundAs: boundAs(instance.name),
				inUse: inUse(instance.name),
				deployedAccess: deployedAccess(instance.name),
				...jobsOf(mine, instance.name, present),
			};
		});
		views.push(...pendingViews(mine, views, boundAs, present));
		views.sort((left, right) => left.name.localeCompare(right.name));
		// What answers each name, as the deploy resolves it.
		const resolved = await targetBindings({
			project: input.project,
			target,
			config: document.config,
			declared: names,
			instances: all,
			previews: inventory.previews,
		});
		const bindingViews: BindingView[] = resolved.names.map((binding) => ({
			declared: binding.declared,
			resource: binding.resource,
			explicit: bindings?.databases?.[binding.declared] !== undefined,
			state: bindingState(binding),
			sharedFrom:
				binding.status === "shared"
					? targetStage(binding.instance.owner)
					: null,
			problem: resolutionProblem(binding, stage) ?? null,
			deployed:
				receipt?.databases.find(
					(database) => database.name === binding.declared,
				)?.resource ?? null,
		}));
		return ok({
			resources: views,
			bindings: bindingViews,
			/** Whether bindings and resources can be changed here; a preview takes its base's. */
			base: target.kind === "preview" ? target.environment : null,
		});
	},
);

const REGION = /^[a-z0-9-]{3,40}$/u;

/** Where a new resource is created, as the request chose it, or why it cannot be. */
async function chosenProvider(
	kind: ResourceKind,
	input: {
		readonly provider?: string;
		readonly region?: string;
		readonly connection?: string;
	},
): Promise<ProviderSpec | string> {
	const provider = input.provider ?? "";
	if (!KNOWN_PROVIDERS[provider]?.includes(kind))
		return "Choose a provider that can run a database.";
	if (provider === EXTERNAL_PROVIDER || provider === "local")
		return "Choose a connection of this workspace.";
	if (!input.region || !REGION.test(input.region)) return "Choose a region.";
	const options: Record<string, unknown> = {
		region: input.region,
		...(input.connection ? { connection: input.connection } : {}),
	};
	const id = connectionReference(provider, options);
	// AWS without a connection is the workspace's own account; everything else needs one.
	if (!id && provider !== "aws")
		return "Choose a connection of this workspace.";
	if (id && !usableConnection(await connections.get(id)))
		return `Add workspace connection ${id} first.`;
	return { [provider]: options };
}

/** Create a resource in an environment, or retry one that failed. The worker provisions it. */
export const createInstance = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/projects/:project/environments/:environment/instances",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			invalidName: 422,
			invalidResource: 422,
			unreachable: 422,
			notFound: 404,
			conflict: 409,
		},
	},
	async (input: {
		readonly project: string;
		readonly environment: string;
		readonly kind: string;
		readonly name: string;
		readonly provider?: string;
		readonly region?: string;
		readonly connection?: string;
		/** For an external database (`provider: "external"`): its Postgres connection URL. Never returned. */
		readonly url?: string;
		/** For such a database: false records it without connecting first, for one the console cannot reach. */
		readonly check?: boolean;
	}) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const environment = validName(input.environment);
		if (!environment.ok) return environment;
		if (!(await project(input.project)))
			return fail("notFound", "No such project.");
		if (!isResourceKind(input.kind))
			return fail("invalidResource", `"${input.kind}" is not a resource kind.`);
		const problem = resourceNameProblem(input.name);
		if (problem) return fail("invalidResource", problem);
		const known = await projectTargets(input.project);
		const owner = known.target(environment.value);
		if (owner.kind === "preview")
			return fail(
				"invalidResource",
				"A preview's resources are copies of its base environment's. Create the resource there.",
			);
		const target = {
			project: input.project,
			owner,
			kind: input.kind,
			name: input.name,
		};
		const existing = await hostPort.records.getResource(
			input.project,
			environment.value,
			input.kind,
			input.name,
		);
		// Creating under a preview's name is refused; retrying or replacing what is on record is not.
		if (!existing) {
			const reserved = environmentNameProblem(
				environment.value,
				known.inventory.previews,
			);
			if (reserved) return fail("invalidName", reserved);
		}
		const foreign = existing && ownerProblem(existing, owner);
		if (foreign) return fail("conflict", foreign);
		// Its removal failed, so it may be partly gone: it is removed again, never created again.
		if (existing && retries(existing).remove)
			return fail(
				"conflict",
				`Deleting ${input.name} failed, so it may be partly gone. Delete it again.`,
			);
		// An external database may be given a new connection URL at any time; nothing else is replaced.
		const replacing =
			input.provider === EXTERNAL_PROVIDER && existing?.source === "external";
		if (existing?.status === "ready" && !replacing)
			return fail("conflict", `${input.name} already exists here.`);
		if (await activeResourceJob(target))
			return fail("conflict", `${input.name} is already being worked on.`);
		if (input.provider === EXTERNAL_PROVIDER) {
			// An external database: nothing to provision. The worker records it, or replaces its
			// connection URL, as a job of its own, sealed until then; this checks what it can now.
			if (existing?.source === "telos")
				return fail(
					"conflict",
					`${input.name} was created by Telos here. Delete it first, or use another name.`,
				);
			const url = (input.url ?? "").trim();
			const urlProblem = databaseUrlProblem(url);
			if (urlProblem) return fail("invalidResource", urlProblem);
			// Tested once, here, so a wrong URL is said at once; the worker runs where this does and would learn nothing new.
			if (input.check !== false) {
				const reached = await probe.database(url);
				if (!reached.ok)
					return fail(
						"unreachable",
						`Could not connect to the database: ${reached.detail}. Check the URL. If only your application can reach this database, add it without testing the connection.`,
					);
			}
			const job = await enqueueExternalJob({
				...target,
				owner,
				action: replacing ? "replace" : "adopt",
				access: { url },
			});
			if (!job)
				return fail("conflict", `${input.name} is already being worked on.`);
			return ok({ job: presentJob(job) as JobView | null });
		}
		// A retry finishes what is on record; moving a resource is never a retry.
		const spec = existing
			? existing.provider
			: await chosenProvider(input.kind, input);
		if (typeof spec === "string") return fail("invalidResource", spec);
		const job = await enqueueResourceJob({
			...target,
			action: "create",
			provider: spec,
		});
		if (!job)
			return fail("conflict", `${input.name} is already being worked on.`);
		return ok({ job: presentJob(job) as JobView | null });
	},
);

/** Delete a resource and its data. The caller repeats its name, since nothing brings the data back. */
export const deleteInstance = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/projects/:project/environments/:environment/instances/:kind/:name/delete",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			invalidResource: 422,
			notFound: 404,
			conflict: 409,
		},
	},
	async (input: {
		readonly project: string;
		readonly environment: string;
		readonly kind: string;
		readonly name: string;
		readonly confirm: string;
	}) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		if (!isResourceKind(input.kind))
			return fail("invalidResource", `"${input.kind}" is not a resource kind.`);
		const { inventory, target: resolve } = await projectTargets(input.project);
		const target = resolve(input.environment);
		const record = await hostPort.records.getResource(
			input.project,
			targetStage(target),
			input.kind,
			input.name,
		);
		const ref = { kind: input.kind, name: input.name, owner: target };
		// Being created (its record written or not yet): the delete is queued behind the create
		// and runs once it ends, whatever it made. Any other work in flight refuses it.
		const active = await activeResourceJob({ project: input.project, ...ref });
		const afterCreate = active?.action === "create";
		if (!record && !afterCreate) return fail("notFound", "No such resource.");
		// The one rule for removing an instance, the same one the job that removes it checks again.
		const problems = [
			...(await instanceDeletionProblems(hostPort, input.project, ref, {
				receipts: inventory.receipts,
				footprints: inventory.footprints,
				inFlight: active !== undefined && !afterCreate,
			})),
		];
		// The next deploy is in use too: a name bound to it in the settings would be left
		// answered by nothing. A name it answers by default (its own) just goes unanswered,
		// which the canvas shows and readiness blocks until a database answers it.
		const bound =
			target.kind === "environment"
				? configuredBindings(
						(await readDocument(input.project)).config?.environments[
							target.name
						]?.bindings?.databases,
						input.name,
					)
				: [];
		if (bound.length > 0)
			problems.push(
				`${input.name} answers ${listWords(bound)} from the next deploy (bound in ${target.name}'s settings). Bind ${bound.length === 1 ? "that name" : "those names"} to another database first.`,
			);
		if (problems.length > 0) return fail("conflict", problems.join("\n"));
		if (input.confirm !== input.name)
			return fail(
				"invalidResource",
				`Type ${input.name} to confirm; its data cannot be recovered.`,
			);
		// Telos did not create an external database: the worker forgets its record and access, and
		// leaves the database alone. Anything else is deleted by a build; one being created, once
		// its create ends.
		const job = await enqueueResourceJob(
			afterCreate
				? { project: input.project, ...ref, action: "destroy", afterCreate }
				: record?.source === "telos"
					? { project: input.project, ...ref, action: "destroy" }
					: record
						? {
								project: input.project,
								...ref,
								owner: record.owner,
								action: "forget",
							}
						: { project: input.project, ...ref, action: "destroy" },
		);
		if (!job)
			return fail("conflict", `${input.name} is already being worked on.`);
		return ok({ job: presentJob(job) as JobView | null });
	},
);

/** The declared names a settings document binds to `resource`, other than its own. */
function configuredBindings(
	databases: Readonly<Record<string, string>> | undefined,
	resource: string,
): string[] {
	return Object.entries(databases ?? {})
		.filter(([declared, bound]) => bound === resource && declared !== resource)
		.map(([declared]) => declared);
}

/**
 * Give an environment its own instance of every resource another
 * environment has: each starts empty, on the same provider. Resources the
 * environment already has are left alone.
 */
export const copyInstances = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/projects/:project/environments/:environment/instances/copy",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			invalidName: 422,
			invalidResource: 422,
			notFound: 404,
		},
	},
	async (input: {
		readonly project: string;
		readonly environment: string;
		readonly from: string;
	}) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const environment = validName(input.environment);
		if (!environment.ok) return environment;
		if (!(await project(input.project)))
			return fail("notFound", "No such project.");
		if (input.from === environment.value)
			return fail("invalidResource", "Choose another environment to copy.");
		const { target: resolve } = await projectTargets(input.project);
		const into = resolve(environment.value);
		if (into.kind === "preview")
			return fail(
				"invalidResource",
				"A preview's resources are copies of its base environment's already.",
			);
		const from = resolve(input.from);
		// A preview holds only copies, which are never copied on; without this the copy would quietly do nothing.
		if (from.kind === "preview")
			return fail(
				"invalidResource",
				"Copy from an environment, not a preview.",
			);
		const reserved = environmentNameProblem(
			environment.value,
			await hostPort.records.listPreviews(input.project),
		);
		if (reserved) return fail("invalidName", reserved);
		const all = await hostPort.records.listResources(input.project);
		const mine = new Set(
			instancesOf(all, into).map(
				(instance) => `${instance.kind}.${instance.name}`,
			),
		);
		const queued: JobView[] = [];
		const jobs = await listResourceJobs();
		for (const source of instancesOf(all, from)) {
			// A database that exists elsewhere is one database; another environment needs its own, recorded by hand.
			if (source.source !== "telos") continue;
			if (mine.has(`${source.kind}.${source.name}`)) continue;
			// One being deleted there is going: not made again here.
			if (
				source.status === "destroying" ||
				beingRemoved(
					{
						project: input.project,
						kind: source.kind,
						name: source.name,
						owner: from,
					},
					jobs,
				)
			)
				continue;
			const job = await enqueueResourceJob({
				project: input.project,
				owner: into,
				kind: source.kind,
				name: source.name,
				action: "create",
				provider: source.provider,
			});
			if (job) queued.push(presentJob(job));
		}
		return ok({ jobs: queued });
	},
);

/**
 * Mark a resource job in flight as failed, by the one rule for ending
 * work in flight (`failResourceJobByOperator`): one that has asked for no
 * build is cancelled, having done nothing; one whose build could be
 * neither found nor shown not to exist is forced, and may have run.
 * Either releases its project; the response says which (`act`). Refused
 * for any other job, which ends on its own.
 */
export const failResourceJob = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/projects/:project/resource-jobs/:id/fail",
		errors: { unauthorized: 401, forbidden: 403, notFound: 404, notStuck: 409 },
	},
	async (input: { readonly project: string; readonly id: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const job = (await listResourceJobs()).find(
			(candidate) =>
				candidate.id === input.id && candidate.project === input.project,
		);
		if (!job)
			return fail(
				"notFound",
				`No resource job ${input.id} of ${input.project} on record`,
			);
		const ended = await failResourceJobByOperator(input.project, input.id);
		if (!ended)
			return fail(
				"notStuck",
				"Only a resource job that has not asked for its build, or whose build cannot be found, can be marked as failed; this one ends on its own.",
			);
		return ok({ job: presentJob(ended.job), act: ended.act });
	},
);

/**
 * The latest log of a resource job's build (a database created, deleted, or
 * changed), as a deploy's activity gives its own: so a create that failed
 * says why in the database's drawer, not only behind a link to the build.
 */
export const resourceJobLog = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects/:project/resource-jobs/:id/log",
		errors: { unauthorized: 401, forbidden: 403, notFound: 404 },
	},
	async (input: { readonly project: string; readonly id: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const job = (await listResourceJobs()).find(
			(candidate) =>
				candidate.id === input.id && candidate.project === input.project,
		);
		if (!job)
			return fail(
				"notFound",
				`No resource job ${input.id} of ${input.project} on record`,
			);
		const buildId = "buildId" in job ? job.buildId : undefined;
		let lines: readonly string[] = [];
		let logError: string | null = null;
		if (buildId)
			try {
				lines = await executor.logs(buildId, 200);
			} catch {
				logError = "The log is temporarily unavailable. Try again.";
			}
		return ok({
			status: job.status,
			hasBuild: !!buildId,
			logError,
			lines: lines.map(stripVTControlCharacters).join("\n").slice(-64000),
		});
	},
);
