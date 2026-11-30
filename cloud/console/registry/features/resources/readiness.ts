import type { ApplicationCatalog } from "@telos/compiler";
import {
	type ConfigDocument,
	connectionReference,
	PROJECT_SECRETS_STAGE,
	packageLegacySecret,
	readPlacement,
	type Target,
	targetEnvironment,
	targetStage,
	usableConnection,
	validateConfigDocument,
	WORKSPACE_CONNECTIONS,
} from "telos/platform";
import { hostPort } from "~registry/ports/host/host.port.ts";
import { connections } from "../connections/store.ts";
import { targetBindings } from "./bindings.ts";
import {
	activeJobsIn,
	didNothing,
	holdsDeploys,
	latestResourceJob,
	listResourceJobs,
	type ResourceJob,
} from "./jobs.ts";

/**
 * One thing that stands between a target and a deploy, with what it is
 * about, so a page can word it without reading the prose: `missing`, no
 * database answers a declared name; `creating`, the database answering it
 * is being made (`waits` when queued or running work of the console makes
 * it, which a deploy queued now waits for); `create-failed`, making it
 * failed; `deleting`, it is being deleted (or forgotten); `delete-failed`,
 * deleting it failed; `foreign`, someone else's instance is in the way;
 * `secret` and `connection`, one the providers need is missing;
 * `configuration`, anything else the settings say.
 */
export type ReadinessIssue = {
	readonly kind:
		| "configuration"
		| "connection"
		| "secret"
		| "missing"
		| "creating"
		| "create-failed"
		| "deleting"
		| "delete-failed"
		| "foreign";
	/** In words, as `deploymentProblems` says it. */
	readonly message: string;
	/** The resource, secret, or connection it is about. */
	readonly subject: string | null;
	/** For a database: the declared name it answers, when it is not its own. */
	readonly declared: string | null;
	/** A deploy queued now waits for this to end rather than failing on it. */
	readonly waits: boolean;
};

const issue = (
	kind: ReadinessIssue["kind"],
	message: string,
	subject: string | null = null,
	declared: string | null = null,
	waits = false,
): ReadinessIssue => ({ kind, message, subject, declared, waits });

/**
 * What stands between an environment and a deploy, in words: the messages
 * of `readinessIssues`. A run checks it just before building, against the
 * settings it was frozen with.
 */
export async function deploymentProblems(
	project: string,
	target: Target,
	config: ConfigDocument,
	catalog: ApplicationCatalog,
): Promise<string[]> {
	return [
		...new Set(
			(
				await readinessIssues(project, target, config, catalog, {
					started: true,
				})
			).map((found) => found.message),
		),
	];
}

/**
 * What stands between an environment and a deploy: its configuration, the
 * connections and secrets its providers need, and a ready resource behind
 * every database the application declares, as `resolveBindings` (which the
 * deploy also asks) says. An environment's own configuration and resources
 * are read; a preview reads its base's settings and follows its recorded
 * decisions: a shared instance has to be ready, and one it owns but does
 * not have yet is made on its deploy from its base's, which has to be. A
 * database the console's queued or running work is making is said to be
 * waited for (`waits`): a deploy queued now starts once that work ends
 * (`projectsWithActiveResourceJobs`).
 */
export async function readinessIssues(
	project: string,
	target: Target,
	config: ConfigDocument,
	catalog: ApplicationCatalog,
	options: {
		/**
		 * Asked by a deploy that has started (its own check before building): nothing is
		 * waited for any more, so work in flight is said as what it was when it started.
		 */
		readonly started?: boolean;
		/** The resource jobs on record, when the caller has read them already. */
		readonly jobs?: readonly ResourceJob[];
	} = {},
): Promise<ReadinessIssue[]> {
	const environment = targetEnvironment(target);
	const spec = config.environments[environment];
	if (!spec)
		return [
			issue("configuration", "Configure this environment before deploying."),
		];
	const problems: ReadinessIssue[] = validateConfigDocument(
		{ version: 5, environments: { [environment]: spec } },
		{
			runtimes: catalog.layout.runtimes.map((r) => r.name),
			databases: catalog.databases.map((r) => r.name),
			webApps: catalog.webApps.map((r) => r.name),
		},
	).map((message) => issue("configuration", message));
	const requiredSecrets = new Set(catalog.secrets);
	// Databases are bound, not placed: only what the application itself runs on is selected here.
	const selected = [
		spec.provider,
		...(spec.dns ? [spec.dns] : []),
		...Object.values(spec.services?.runtimes ?? {}),
		...Object.values(spec.services?.webApps ?? {}),
	];
	for (const spec of selected) {
		const placement = readPlacement(spec);
		if (placement) {
			const { provider, options } = placement;
			const id = connectionReference(provider, options);
			const legacy = id ? undefined : packageLegacySecret(provider);
			if (legacy) requiredSecrets.add(legacy);
			if (id && !usableConnection(await connections.get(id)))
				problems.push(
					issue("connection", `Add workspace connection ${id}.`, id),
				);
		}
	}
	// What answers each declared database, as the deploy will resolve it.
	const resolved = await targetBindings({
		project,
		target,
		config,
		declared: catalog.databases.map(({ name }) => name),
	});
	const jobs = options.jobs ?? (await listResourceJobs());
	/** What a deploy queued now does about work in flight on a database, or what a started one says of it. */
	const pending = (named: string, what: string) =>
		options.started
			? `${named} ${what === "created" ? "was still being created" : "was being worked on"} when this deploy started; deploy again once ${what === "created" ? "it is ready" : "that work ends"}.`
			: `${named} ${what === "created" ? "is still being created" : "is being worked on"}; a deploy waits for it.`;
	for (const binding of resolved.names) {
		const { resource, declared } = binding;
		const bound = resource === declared ? null : declared;
		const answering = bound ? ` (bound to ${declared})` : "";
		const named = `Database resource ${resource}${answering}`;
		const key =
			"instance" in binding ? { project, ...binding.instance } : undefined;
		// The work in flight on it (a delete queued behind its create is two), and its newest job.
		const active = key ? activeJobsIn(jobs, key) : [];
		const making = active.some(
			(job) => job.action === "create" || job.action === "adopt",
		);
		const removing = active.some(
			(job) => job.action === "destroy" || job.action === "forget",
		);
		const latest = key ? latestResourceJob(key, jobs) : undefined;
		// Being made, but a delete is queued behind the create: it will not be there to answer.
		const madeThenDeleted = issue(
			"deleting",
			`${named} is being created and then deleted: a delete is queued behind its create. Keep it, or bind the name to another database.`,
			resource,
			bound,
		);
		const creating = issue(
			"creating",
			pending(named, "created"),
			resource,
			bound,
			true,
		);
		if (binding.status === "missing")
			problems.push(
				making && removing
					? madeThenDeleted
					: making
						? creating
						: latest?.status === "failed" &&
								!didNothing(latest) &&
								(latest.action === "create" || latest.action === "adopt")
							? issue(
									"create-failed",
									`${named} could not be created. Add it again, or bind the name to another database.`,
									resource,
									bound,
								)
							: issue(
									"missing",
									`Create database resource ${resource}${answering} before deploying.`,
									resource,
									bound,
								),
			);
		else if (binding.status === "not-ready") {
			const { state } = binding;
			// A create (or a retry of one) queued or running now supersedes an earlier failure: the
			// database is being created, and a deploy waits for it, as `waitsFor` says too. So does
			// other work that holds the project's deploys (`holdsDeploys`), such as a URL being replaced.
			problems.push(
				state.status === "destroying" || (removing && !making)
					? issue("deleting", `${named} is being deleted.`, resource, bound)
					: making && removing
						? madeThenDeleted
						: making
							? creating
							: active.some(holdsDeploys)
								? issue(
										"creating",
										pending(named, "worked on"),
										resource,
										bound,
										true,
									)
								: state.status === "failed"
									? issue(
											"create-failed",
											`${named} could not be created. Retry it, or bind the name to another database.`,
											resource,
											bound,
										)
									: issue(
											"creating",
											`${named} is not ready (${state.status}).`,
											resource,
											bound,
										),
			);
		} else if (binding.status === "removal-failed")
			problems.push(
				issue(
					"delete-failed",
					`${named} could not be deleted from ${targetStage(binding.instance.owner)}, so it does not answer deploys. Delete it again${binding.instance.owner.kind === "environment" && binding.instance.owner.name === environment ? ", or bind the name to another resource" : ""}.`,
					resource,
					bound,
				),
			);
		else if (binding.status === "foreign")
			problems.push(issue("foreign", binding.problem, resource, bound));
		else if (
			(binding.status === "bound" || binding.status === "shared") &&
			removing
		)
			// Ready still, but deleted before any deploy queued now could start.
			problems.push(
				issue("deleting", `${named} is being deleted.`, resource, bound),
			);
		// Two names answered by one resource are reported with the configuration's problems above.
	}
	const names = new Set([
		...(await hostPort.secrets.list(project, environment)),
		...(target.kind === "preview"
			? await hostPort.secrets.list(project, targetStage(target))
			: []),
		...(await hostPort.secrets.list(project, PROJECT_SECRETS_STAGE)),
		...(await hostPort.secrets.list(
			WORKSPACE_CONNECTIONS.project,
			WORKSPACE_CONNECTIONS.stage,
		)),
	]);
	for (const name of requiredSecrets)
		if (!names.has(name))
			problems.push(issue("secret", `Set required secret ${name}.`, name));
	// Each said once: two names can meet the same problem.
	return problems.filter(
		(found, index) =>
			problems.findIndex((other) => other.message === found.message) === index,
	);
}
