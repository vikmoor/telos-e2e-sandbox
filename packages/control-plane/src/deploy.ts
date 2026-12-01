import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ApplicationCatalog, buildModel } from "@telos/compiler";
import { migrateDeployed } from "telos/internal/deployed";
import {
	type BuildManifest,
	type DeploymentPlan,
	type DeploymentReceipt,
	type DeployOrigin,
	decodeReceipt,
	type EnvironmentConfig,
	KIND_KEYS,
	type Provider,
	type ProviderSpec,
	previewBaseProblem,
	previewNameProblem,
	previewRepairProblem,
	previewSourceProblem,
	RESOURCE_KINDS,
	type ReceiptDatabase,
	type ResourceKind,
	readPlacement,
	type SourceIdentity,
	sourceIdentity,
	type Target,
	type TelosConfig,
	targetLabel,
} from "telos/platform";
import { bindResources } from "./bind-databases.ts";
import { loadConfig, loadHost } from "./config.ts";
import { localHost, stageDirectory } from "./local-host.ts";
import { previewContext, previewRecord, updatePreview } from "./previews.ts";
import {
	assignProviders,
	OUTPUT,
	providerForComponent,
	stageProgram,
} from "./program.ts";
import type { BoundResource, ResourceRunner } from "./resources.ts";
import { confirmTarget, removalRoute, scopeFor, stageTarget } from "./scope.ts";
import { secretReader, stageSecrets } from "./secrets.ts";
import { openStack } from "./stack.ts";
import {
	assertAttemptCurrent,
	planDeployment,
	retireResolvedFootprints,
	stageProviders,
	wholeStageProvider,
} from "./stage.ts";

type DeployStageOptions = {
	readonly root: string;
	readonly stage: string;
	readonly catalog: ApplicationCatalog;
	readonly build: BuildManifest;
	readonly buildDirectory: string;
	readonly log?: (message: string) => void;
	/** Supply explicit configuration for a programmatic deployment. */
	readonly config?: TelosConfig;
	/** For a console deploy: its run, commit, and the two revisions of its frozen settings, recorded on the receipt. */
	readonly execution?: {
		readonly runId: string;
		readonly commit: string;
		/** The frozen document's revision, as the snapshot carries it. */
		readonly documentRevision: string;
		/** The run's deployment-settings revision. */
		readonly settingsRevision?: string;
	};
	/**
	 * The target as resolved before it got here (a console run's, from its
	 * snapshot): deployed as given, checked against the records
	 * (`confirmTarget`), and never classified again.
	 */
	readonly target?: Target;
	/** For previews: the environment this stage copies. Needed for a named preview's first deploy; otherwise read from its record or the prefix rule. Not with `target`, which says it. */
	readonly from?: string;
	/** For previews: a lifetime other than the base's setting. */
	readonly ttl?: string;
	/** For previews: what created it, recorded on the preview. */
	readonly origin?: DeployOrigin;
	readonly number?: number;
	readonly sha?: string;
	readonly branch?: string;
	/** For previews: the repository and directory deployed, recorded on a preview it creates. */
	readonly source?: SourceIdentity;
	/** How a preview's own resource instances are created; Pulumi by default. */
	readonly runner?: ResourceRunner;
	/** How a recorded provider spec becomes a provider; its package by default. */
	readonly materialize?: (
		spec: ProviderSpec,
		where: string,
	) => Promise<Provider>;
	/** How the stage's Pulumi stack is opened; `openStack` by default. Tests stand in for Pulumi with it. */
	readonly openStack?: (
		options: Parameters<typeof openStack>[0],
	) => Promise<Pick<Awaited<ReturnType<typeof openStack>>, "up">>;
};

type Log = (message: string) => void;

/** Plan and realize one stage. The caller has already built. */
export async function deployStage(
	options: DeployStageOptions,
): Promise<DeploymentReceipt> {
	const log = options.log ?? (() => undefined);
	const prepared = await prepareDeploy(options, log);
	const receipt = await applyDeploy(options, prepared, log);
	return publishDeploy(options, prepared, receipt, log);
}

type PreparedDeploy = Awaited<ReturnType<typeof prepareDeploy>>;

/**
 * Everything settled before the application's infrastructure changes: the
 * target and its scope and the stage's secrets, checked; the preview's
 * record, written if absent; and the databases' bindings, which for a
 * preview may create (or resume) its own database instances. Only the
 * stack is left: a failure here leaves at most that record and those
 * instances, which the preview's removal takes.
 */
async function prepareDeploy(options: DeployStageOptions, log: Log) {
	const stage =
		options.from && options.stage === "local" ? undefined : options.stage;
	const loaded =
		options.config ??
		(await loadConfig(options.root, {
			stage: options.from ? undefined : stage,
		}));
	const host = options.config
		? (options.config.host ?? localHost(options.root))
		: await loadHost(options.root, stage);
	const target = options.target
		? await confirmTarget(
				loaded,
				host,
				options.catalog.application,
				options.stage,
				givenTarget(options.target, options.from),
				"deploy",
			)
		: await stageTarget(
				loaded,
				host,
				options.catalog.application,
				options.stage,
				options.from,
				"deploy",
			);
	const scope = scopeFor(
		loaded,
		target,
		options.ttl ? { ttl: options.ttl } : {},
		"deploy",
	);
	const { entry, previewSettings } = scope;
	if (previewSettings && options.origin === "branch")
		throw new Error(
			`${options.stage} is a preview, and a branch deploys only an environment. Deploy a preview with --origin pr (a pull request's) or --origin manual.`,
		);
	const plan = planDeployment(options.catalog, options.build, options.stage);
	// This attempt, as its footprint names it: a console run's id, or one of its own.
	const attempt = options.execution?.runId ?? randomBytes(8).toString("hex");
	const attemptAt = new Date().toISOString();
	// Read before anything changes: the receipt is published only over this one (`putReceiptIfUnchanged`).
	const before = await host.records.getReceipt(plan.application, options.stage);
	const assignments = assignProviders(entry, plan);
	const whole = wholeStageProvider(assignments);
	if (!whole)
		for (const { provider, kinds } of assignments) {
			if (!kinds.includes("runtime")) continue;
			for (const [kind, declared] of [
				["bucket", plan.buckets],
				["cache", plan.caches],
			] as const)
				if (declared?.length && !provider.runtimeResources?.includes(kind))
					throw new Error(
						`Runtime provider "${provider.name}" cannot use managed ${kind} bindings.`,
					);
		}
	const secrets = await stageSecrets(host, scope, plan, assignments);
	const origin = {
		...(options.origin && options.origin !== "branch"
			? { origin: options.origin }
			: {}),
		...(options.number !== undefined ? { number: options.number } : {}),
		...(options.sha ? { sha: options.sha } : {}),
		...(options.branch ? { branch: options.branch } : {}),
		...(options.source ? { source: sourceIdentity(options.source) } : {}),
	};
	if (previewSettings) {
		// The record exists before anything is made for the preview, so a failed first deploy
		// leaves a preview that is listed, expires, and is removed with what it holds. Of two
		// first deploys one creates it; the other is refused if it names another base or source.
		await updatePreview(
			host,
			plan.application,
			options.stage,
			async (previous) => {
				const route = previous && removalRoute(loaded, previous.environment);
				const problem =
					previewBaseProblem(scope.target, previous, route) ??
					(previous?.source && origin.source
						? previewSourceProblem(
								previous,
								previous.source,
								origin.source,
								route,
							)
						: undefined);
				if (problem) throw new Error(problem);
				const repair =
					previous &&
					previewRepairProblem(
						previous,
						await host.records.listResources(plan.application),
					);
				if (repair) throw new Error(repair);
				if (previous) return undefined;
				const receipt = await host.records.getReceipt(
					plan.application,
					options.stage,
				);
				const taken = previewNameProblem(options.stage, [
					...(receipt ? [receipt.target] : []),
					...(await host.records.listResources(plan.application)).map(
						(instance) => instance.owner,
					),
				]);
				if (taken) throw new Error(taken);
				return previewRecord(
					previewSettings,
					options.stage,
					new Date().toISOString(),
					origin,
				);
			},
		);
	}
	const bound: BoundResource[] = [];
	if (!whole)
		for (const kind of RESOURCE_KINDS) {
			bound.push(
				...(await bindResources({
					root: options.root,
					host,
					project: plan.application,
					scope,
					kind,
					declared: (plan[KIND_KEYS[kind]] ?? []).map(({ name }) => name),
					...(options.runner ? { runner: options.runner } : {}),
					...(options.materialize ? { materialize: options.materialize } : {}),
					log,
				})),
			);
		}
	const previews = await previewContext(loaded, host, plan.application, scope);
	return {
		host,
		scope,
		plan,
		attempt,
		attemptAt,
		before,
		assignments,
		whole,
		secrets,
		origin,
		bound,
		previews,
	};
}

/** Realize the stage: by its whole-stage provider, or by its Pulumi program. Returns the receipt it earned. */
async function applyDeploy(
	options: DeployStageOptions,
	prepared: PreparedDeploy,
	log: Log,
): Promise<Omit<DeploymentReceipt, "target">> {
	const { host, scope, plan, whole, secrets, bound, previews } = prepared;
	const { entry } = scope;
	const directory = stageDirectory(options.root, options.stage);
	mkdirSync(directory, { recursive: true });
	writeFileSync(
		join(directory, "plan.json"),
		`${JSON.stringify(plan, null, "\t")}\n`,
	);
	await host.records.putCatalog(
		plan.application,
		plan.catalogFingerprint,
		options.catalog,
	);
	// Best-effort review artifacts alongside the catalog (never block a deploy).
	if (host.records.putModel) {
		try {
			await host.records.putModel(
				plan.application,
				plan.catalogFingerprint,
				buildModel(options.root),
			);
		} catch {
			// Skip when deploying from a prebuilt package without TypeScript sources.
		}
	}
	if (host.records.putStoryboard) {
		const storyboardFile = join(
			options.root,
			".telos",
			"test",
			"storyboard.json",
		);
		if (existsSync(storyboardFile)) {
			try {
				await host.records.putStoryboard(
					plan.application,
					plan.catalogFingerprint,
					JSON.parse(readFileSync(storyboardFile, "utf8")) as unknown,
				);
			} catch {
				// Ignore unreadable storyboard snapshots.
			}
		}
	}
	const common = {
		root: options.root,
		stage: options.stage,
		plan,
		buildDirectory: options.buildDirectory,
		stageDirectory: directory,
		secrets,
		readSecret: secretReader(secrets, options.stage),
		log,
	};
	if (whole?.deploy) {
		const result = await whole.deploy(common);
		const databases: ReceiptDatabase[] = [];
		for (const database of plan.databases) {
			const target = result.databases?.[database.name];
			if (!target)
				throw new Error(
					`Provider "${whole.name}" deployed without saying where database "${database.name}" is.`,
				);
			const applied = await migrateDeployed({
				url: target.directUrl ?? target.url,
				migrations: join(options.buildDirectory, database.migrations),
			});
			log(
				`database ${database.name}: ${applied.length ? `applied ${applied.join(", ")}` : "up to date"}`,
			);
			databases.push({
				name: database.name,
				applied,
				provider: whole.name,
				resource: database.name,
				realizedBy: "stage",
			});
		}
		return {
			...result.receipt,
			provider: whole.name,
			providers: stageProviders(entry, plan),
			runtimes: result.receipt.runtimes.map((runtime) => ({
				...runtime,
				provider: whole.name,
			})),
			databases,
			webApps: result.receipt.webApps.map((app) => ({
				...app,
				provider: whole.name,
			})),
		};
	}
	// Written before anything changes: whatever becomes of this attempt, the instances it hands
	// over stay protected until a deploy of the target completes or the target is removed.
	await host.records.putFootprint(plan.application, {
		target: scope.target,
		attempt: prepared.attempt,
		instances: bound.map(({ answeredBy: { kind, name, owner } }) => ({
			kind,
			name,
			owner,
		})),
		at: prepared.attemptAt,
	});
	// A build that outlived its run (marked failed meanwhile) must not apply an older program over a later deploy.
	await assertAttemptCurrent(
		host,
		plan.application,
		options.stage,
		prepared.before,
		prepared.attempt,
		"deploy",
	);
	const stack = await (options.openStack ?? openStack)({
		project: plan.application,
		stage: options.stage,
		stageDirectory: directory,
		state: await host.state(plan.application, options.stage),
		program: stageProgram({
			...common,
			entry,
			databases: Object.fromEntries(
				bound.flatMap(({ declared, access }) =>
					!("kind" in access) ? [[declared, access]] : [],
				),
			),
			buckets: Object.fromEntries(
				bound.flatMap(({ declared, access }) =>
					"kind" in access && access.kind === "s3" ? [[declared, access]] : [],
				),
			),
			caches: Object.fromEntries(
				bound.flatMap(({ declared, access }) =>
					"kind" in access && access.kind === "upstash"
						? [[declared, access]]
						: [],
				),
			),
			...(previews ? { previews } : {}),
		}),
		log,
	});
	const result = await stack.up({
		onOutput: (line) => log(line.trimEnd()),
	});
	return {
		...receiptFromOutputs(plan, entry, result.outputs, bound),
		providers: stageProviders(entry, plan),
	};
}

/**
 * Publish the receipt over the one read before the deploy began, then
 * retire the footprints it resolves and renew the preview's record. Once
 * the receipt is published the deploy has completed: neither of those
 * fails it (each is tried again, then logged).
 */
async function publishDeploy(
	options: DeployStageOptions,
	prepared: PreparedDeploy,
	receipt: Omit<DeploymentReceipt, "target">,
	log: Log,
): Promise<DeploymentReceipt> {
	const { host, scope, plan, origin } = prepared;
	const written: DeploymentReceipt = {
		...receipt,
		...options.execution,
		target: scope.target,
	};
	if (
		!(await host.records.putReceiptIfUnchanged(
			plan.application,
			written,
			prepared.before,
		))
	) {
		// This attempt's program was applied after the receipt now current, whose deploy may
		// have retired this attempt's footprint: written again, timed now, so it is
		// outstanding against that receipt and what runs there reads as uncertain.
		if (!prepared.whole)
			await host.records.putFootprint(plan.application, {
				target: scope.target,
				attempt: prepared.attempt,
				instances: prepared.bound.map(
					({ answeredBy: { kind, name, owner } }) => ({
						kind,
						name,
						owner,
					}),
				),
				at: new Date().toISOString(),
			});
		throw new Error(
			`Superseded: ${options.stage} has a newer receipt than the one this deploy began from (another deploy completed meanwhile), so this deploy's receipt is not published and the newer one stays current. What this deploy put up may differ from that receipt: deploy ${options.stage} again to make it match.`,
		);
	}
	// The receipt now says what runs there, so this attempt's footprint and every earlier one are resolved.
	await retireResolvedFootprints(
		host,
		plan.application,
		options.stage,
		prepared.attemptAt,
		log,
	);
	const { previewSettings } = scope;
	if (previewSettings) {
		const deployedAt = written.deployedAt;
		// Renewed after the receipt, which this deploy's record would otherwise claim before it was
		// published. The receipt is live now, so the deploy has completed: a renewal that keeps
		// failing is logged, never thrown, and the next deploy (or, at the old expiry, the reaper) corrects the record.
		for (const last of [false, true])
			try {
				await updatePreview(host, plan.application, options.stage, (previous) =>
					previewRecord(
						previewSettings,
						options.stage,
						deployedAt,
						{ ...origin, deployed: true },
						previous,
					),
				);
				break;
			} catch (error) {
				if (last)
					log(
						`deployed, but preview ${options.stage}'s record could not be renewed (${(error as Error).message}): it keeps its earlier commit and expiry until the next deploy`,
					);
			}
	}
	return decodeReceipt(written);
}

type Outputs = Readonly<Record<string, { readonly value: unknown }>>;

function receiptFromOutputs(
	plan: DeploymentPlan,
	entry: EnvironmentConfig,
	outputs: Outputs,
	bound: readonly BoundResource[],
): Omit<DeploymentReceipt, "target"> {
	const resourceOf = (kind: ResourceKind, declared: string) =>
		bound.find(
			(resource) =>
				resource.answeredBy.kind === kind && resource.declared === declared,
		);
	const recordBinding = (kind: ResourceKind, name: string) => {
		const resource = resourceOf(kind, name);
		if (!resource)
			throw new Error(`${kind} ${name} was deployed without a bound resource.`);
		return {
			name,
			provider: providerOfInstance(resource),
			resource: resource.resource,
			instance: resource.answeredBy,
			generation: resource.instance.generation,
		};
	};
	const providerOfInstance = (database: BoundResource) =>
		readPlacement(database.instance.provider)?.provider ?? "?";
	const text = (name: string): string | undefined => {
		const value = outputs[name]?.value;
		return typeof value === "string" ? value : undefined;
	};
	// Providers the application's own stack used; only these wrote details outputs.
	const providers = [
		...new Set(assignProviders(entry, plan).map((a) => a.provider.name)),
	];
	// Everything the stage runs on, databases first as before.
	const everywhere = [
		...new Set([...bound.map(providerOfInstance), ...providers]),
	];
	const details: Record<string, string> = {};
	for (const provider of providers) {
		const value = outputs[OUTPUT.details(provider)]?.value;
		if (!value || typeof value !== "object") continue;
		for (const [key, detail] of Object.entries(
			value as Record<string, unknown>,
		))
			details[providers.length > 1 ? `${provider}.${key}` : key] =
				String(detail);
	}
	return {
		version: 1,
		application: plan.application,
		stage: plan.stage,
		provider: everywhere.join("+"),
		deployedAt: new Date().toISOString(),
		catalogFingerprint: plan.catalogFingerprint,
		runtimes: plan.runtimes.map((runtime) => {
			const url = text(OUTPUT.runtimeUrl(runtime.name));
			const tracing = text(OUTPUT.runtimeTracing(runtime.name));
			return {
				name: runtime.name,
				sha256: runtime.sha256,
				...(tracing === "enabled" ||
				tracing === "disabled" ||
				tracing === "unsupported"
					? { tracing }
					: {}),
				...(url ? { url } : {}),
				provider: providerForComponent(entry, "runtime", runtime.name).name,
			};
		}),
		...(plan.buckets?.length
			? {
					buckets: plan.buckets.map(({ name }) =>
						recordBinding("bucket", name),
					),
				}
			: {}),
		...(plan.caches?.length
			? { caches: plan.caches.map(({ name }) => recordBinding("cache", name)) }
			: {}),
		databases: plan.databases.map((database) => {
			let applied: readonly string[] = [];
			try {
				const parsed = JSON.parse(
					text(OUTPUT.migrated(database.name)) ?? "[]",
				) as unknown;
				if (Array.isArray(parsed)) applied = parsed.map(String);
			} catch {
				applied = [];
			}
			const resource = resourceOf("database", database.name);
			// Every declared database is bound before the stack runs (`accessBindings` refuses otherwise).
			if (!resource)
				throw new Error(
					`Database ${database.name} was deployed without the resource that answers it.`,
				);
			return {
				name: database.name,
				applied,
				provider: providerOfInstance(resource),
				resource: resource.resource,
				instance: resource.answeredBy,
				// The access the application was given: what `accessDrift` compares with the record later.
				generation: resource.instance.generation,
			};
		}),
		webApps: plan.webApps.map((app) => {
			const url = text(OUTPUT.webAppUrl(app.name));
			return {
				name: app.name,
				...(url ? { url } : {}),
				provider: providerForComponent(entry, "webApp", app.name).name,
			};
		}),
		...(Object.keys(details).length > 0 ? { details } : {}),
	};
}

/** A given target, refused when a base named for it as well (`--from`) is not its own. */
function givenTarget(target: Target, from: string | undefined): Target {
	if (
		from !== undefined &&
		(target.kind !== "preview" || target.environment !== from)
	)
		throw new Error(
			`This run is for ${targetLabel(target)}; it cannot also be a preview of ${from}.`,
		);
	return target;
}
