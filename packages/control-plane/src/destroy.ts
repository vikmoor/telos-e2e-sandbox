import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
	type DeploymentFootprint,
	type DeploymentPlan,
	type DeploymentReceipt,
	type Host,
	instancesOf,
	isTarget,
	newClaim,
	type PreviewRecord,
	type Provider,
	type ProviderSpec,
	previewExists,
	type ResourceRecord,
	receiptResources,
	removedWithOwner,
	removePreviewAdvice,
	type StageShape,
	sameTarget,
	type Target,
	type TelosConfig,
	targetLabel,
	targetStage,
} from "telos/platform";
import { loadApplicationName, loadConfig, loadHost } from "./config.ts";
import { materializeProvider } from "./document.ts";
import { localHost, stageDirectory } from "./local-host.ts";
import { instanceDeletionProblems } from "./ownership.ts";
import { previewContext, previewStatuses } from "./previews.ts";
import { assignProviders, stageProgram } from "./program.ts";
import {
	DEPLOY_TAKE_OVER,
	destroyResource,
	type ResourceRunner,
} from "./resources.ts";
import { confirmTarget, removalRoute, scopeFor, stageTarget } from "./scope.ts";
import { readStageSecret, secretReader } from "./secrets.ts";
import { openStack, pulumiWorkDir } from "./stack.ts";
import {
	assertAttemptCurrent,
	readPlan,
	requiredSecrets,
	retireResolvedFootprints,
	wholeStageProvider,
} from "./stage.ts";

/** What removing a stage acts on, read before anything is torn down (`removalSubject`). */
export type RemovalSubject =
	| {
			readonly kind: "present";
			readonly receipt: DeploymentReceipt | undefined;
			/** A preview's record, when the stage is one and has it. */
			readonly record: PreviewRecord | undefined;
			readonly instances: readonly ResourceRecord[];
	  }
	/** A console run's removal of something that is not there: it succeeds with nothing to do, saying so. */
	| { readonly kind: "absent"; readonly message: string };

/**
 * What removing `stage` acts on. A stage is there while it has a receipt
 * or a stored footprint (a deploy or removal of it that did not complete
 * may have put something up, `DeploymentFootprint`), or, for a preview, a
 * record or instances (`previewExists`). A preview left with only a
 * footprint is there: its removal tears its stack down (an empty or
 * missing one is destroyed as nothing), then retires the footprint. A
 * console run's (`given`) removal of a stage that is not there succeeds
 * with nothing to do; named by hand, it is thrown as a mistake.
 */
export async function removalSubject(options: {
	readonly host: Host;
	readonly project: string;
	readonly stage: string;
	readonly target: Target;
	readonly given?: Target;
}): Promise<RemovalSubject> {
	const { host, project, stage, target, given } = options;
	const receipt = await host.records.getReceipt(project, stage);
	// A preview whose first deploy never succeeded has no receipt, only its record and what was made for it.
	const record =
		target.kind === "preview"
			? await host.records.getPreview(project, stage)
			: undefined;
	// A deploy or removal that did not complete may have put something up without a receipt (`DeploymentFootprint`).
	const attempted = (await host.records.listFootprints(project)).some(
		(footprint) => targetStage(footprint.target) === stage,
	);
	const instances = await host.records.listResources(project);
	const present = { kind: "present", receipt, record, instances } as const;
	if (
		receipt ||
		attempted ||
		(target.kind === "preview" && previewExists(stage, record, instances))
	)
		return present;
	if (given?.kind === "preview" && target.kind === "preview")
		return {
			kind: "absent",
			message: `${targetLabel(target)} does not exist; nothing to remove`,
		};
	if (given?.kind === "environment" && target.kind === "environment")
		return {
			kind: "absent",
			message: `no deploy of ${stage} completed, and none left anything to tear down; nothing to remove`,
		};
	throw new Error(`Stage "${stage}" has no receipt; nothing to destroy.`);
}

type DestroyStageOptions = {
	readonly root: string;
	readonly stage: string;
	readonly log?: (message: string) => void;
	/** Supply explicit configuration for a programmatic removal. */
	readonly config?: TelosConfig;
	/**
	 * The target as resolved before it got here (a console run's, from its
	 * snapshot): removed as given, checked against the records
	 * (`confirmTarget`), and never classified again.
	 */
	readonly target?: Target;
	/** This removal attempt, as its footprint names it: a console run's id. One of its own when not given. */
	readonly attempt?: string | undefined;
	/** How the environment's own resource instances are removed; Pulumi by default. */
	readonly runner?: ResourceRunner;
	/** How a recorded provider spec becomes a provider; its package by default. */
	readonly materialize?: (
		spec: ProviderSpec,
		where: string,
	) => Promise<Provider>;
	/** How the stage's Pulumi stack is opened; `openStack` by default. Tests stand in for Pulumi with it. */
	readonly openStack?: (
		options: Parameters<typeof openStack>[0],
	) => Promise<
		Pick<Awaited<ReturnType<typeof openStack>>, "destroy" | "workspace">
	>;
};

type Log = (message: string) => void;

/** Tear down a stage and forget its receipt: Pulumi destroys composed stages; a whole-stage provider destroys its own. */
export async function destroyStage(
	options: DestroyStageOptions,
): Promise<DeploymentReceipt | undefined> {
	const log = options.log ?? (() => undefined);
	const prepared = await prepareRemoval(options, log);
	if (!prepared) return undefined;
	const footprint = await tearDown(options, prepared, log);
	return finishRemoval(options, prepared, footprint, log);
}

type PreparedRemoval = NonNullable<Awaited<ReturnType<typeof prepareRemoval>>>;

/**
 * Everything checked before anything is torn down, so a removal refused
 * for any of these reasons changes nothing: the target and what is there to
 * remove, that it is no preview's base, and that nothing else uses what
 * goes with it. A teardown that fails after this can still leave the stage
 * part removed; its footprint says so. Undefined when there is nothing to
 * remove.
 */
async function prepareRemoval(options: DestroyStageOptions, log: Log) {
	const loaded =
		options.config ??
		(await loadConfig(options.root, { stage: options.stage }));
	const host = options.config
		? (options.config.host ?? localHost(options.root))
		: await loadHost(options.root, options.stage);
	const plan = readPlan(options.root, options.stage);
	const project = plan?.application ?? loadApplicationName(options.root);
	const scope = scopeFor(
		loaded,
		options.target
			? await confirmTarget(
					loaded,
					host,
					project,
					options.stage,
					options.target,
					"remove",
				)
			: await stageTarget(
					loaded,
					host,
					project,
					options.stage,
					undefined,
					"remove",
				),
		{},
		"remove",
	);
	const { entry, target } = scope;
	// Footprints written before this teardown began are what it resolves; a deploy's started since is kept.
	const began = new Date().toISOString();
	const subject = await removalSubject({
		host,
		project,
		stage: options.stage,
		target,
		...(options.target ? { given: options.target } : {}),
	});
	if (subject.kind === "absent") {
		log(subject.message);
		return undefined;
	}
	const { receipt, record, instances } = subject;
	const previews = await previewContext(loaded, host, project, scope);
	// Previews fork this environment's databases and may route through its front door:
	// they are removed first, whether or not its previews are still turned on.
	if (target.kind === "environment") {
		const live = previewStatuses(
			await host.records.listReceipts(project),
			await host.records.listPreviews(project),
		)
			.filter((status) => status.preview.environment === options.stage)
			.map((status) => status.preview.name);
		if (live.length > 0) {
			const route = removalRoute(loaded, options.stage);
			throw new Error(
				`Environment "${options.stage}" is the base of preview(s) ${live.join(", ")}. Remove those first: ${
					route === "cli"
						? "remove each through the programmatic deployment API"
						: route === "console"
							? "close their pull requests, or remove each on its page in Telos Console (Remove preview)"
							: "remove each preview"
				}.`,
			);
		}
	}
	const shape: StageShape = plan ?? {
		application: project,
		stage: options.stage,
		runtimes: (receipt?.runtimes ?? []).map((runtime) => ({
			name: runtime.name,
		})),
		databases: (receipt?.databases ?? []).map((database) => ({
			name: database.name,
		})),
		webApps: (receipt?.webApps ?? []).map((app) => ({ name: app.name })),
		secrets: [],
	};
	const assignments = assignProviders(entry, shape);
	const whole = wholeStageProvider(assignments);
	const owned = whole ? [] : previewHeld(instances, target);
	for (const instance of owned) {
		// What goes with the stage must not be in use by anything else, such as a preview sharing it.
		if (!removedWithOwner(instance)) continue;
		const problems = await instanceDeletionProblems(
			host,
			project,
			{ kind: instance.kind, name: instance.name, owner: instance.owner },
			{ with: instance.owner },
		);
		if (problems.length > 0) throw new Error(problems.join("\n"));
	}
	return {
		loaded,
		host,
		plan,
		project,
		scope,
		began,
		receipt,
		record,
		previews,
		shape,
		assignments,
		whole,
		directory: stageDirectory(options.root, options.stage),
		owned,
	};
}

/**
 * Tear down the application, then the instances that go with the stage; an
 * environment's own resources stay. Returns the footprint it wrote, none
 * for a whole-stage provider.
 */
async function tearDown(
	options: DestroyStageOptions,
	prepared: PreparedRemoval,
	log: Log,
): Promise<DeploymentFootprint | undefined> {
	const { host, plan, project, scope, receipt, whole, directory } = prepared;
	const { entry, target } = scope;
	const attempt =
		options.attempt ?? `removal-${randomBytes(8).toString("hex")}`;
	const footprint: DeploymentFootprint | undefined = whole
		? undefined
		: {
				target,
				attempt,
				at: prepared.began,
				instances: (receipt ? receiptResources(receipt) : []).flatMap(
					({ instance }) =>
						instance && isTarget(instance.owner)
							? [
									{
										kind: instance.kind,
										name: instance.name,
										owner: instance.owner,
									},
								]
							: [],
				),
				removal: true,
			};
	if (footprint) {
		// Written before anything is torn down: until the target is removed or deployed again,
		// what its receipt used stays protected. Retired with the rest once this completes.
		await host.records.putFootprint(project, footprint);
		// A build that outlived its run (marked failed meanwhile) must not tear down what a later deploy put up.
		await assertAttemptCurrent(
			host,
			project,
			options.stage,
			receipt,
			attempt,
			"removal",
		);
	}
	if (whole && !receipt) {
		log(`no deploy of ${options.stage} succeeded; nothing of it to tear down`);
	} else if (whole && receipt) {
		if (!whole.destroy)
			throw new Error(`Provider "${whole.name}" cannot destroy stages.`);
		await whole.destroy({
			root: options.root,
			stage: options.stage,
			stageDirectory: directory,
			receipt,
			...(plan ? { plan } : {}),
			log,
		});
	} else {
		// Pulumi tears down from its state; the program is only needed to open the stack.
		const secrets: Record<string, string> = {};
		for (const name of requiredSecrets(
			prepared.shape,
			prepared.assignments,
			entry.dns,
		)) {
			const value = await readStageSecret(host, project, target, name);
			if (value !== undefined) secrets[name] = value;
		}
		const emptyPlan: DeploymentPlan = plan ?? {
			version: 1,
			application: project,
			stage: options.stage,
			catalogFingerprint: receipt?.catalogFingerprint ?? "",
			runtimes: [],
			databases: [],
			secrets: [],
			webApps: [],
		};
		const stack = await (options.openStack ?? openStack)({
			project,
			stage: options.stage,
			stageDirectory: directory,
			state: await host.state(project, options.stage),
			program: stageProgram({
				root: options.root,
				stage: options.stage,
				plan: emptyPlan,
				databases: {},
				entry,
				buildDirectory: join(options.root, ".telos", "build"),
				stageDirectory: directory,
				secrets,
				readSecret: secretReader(secrets, options.stage),
				log,
				...(prepared.previews ? { previews: prepared.previews } : {}),
			}),
			log,
		});
		await stack.destroy({ onOutput: (line) => log(line.trimEnd()) });
		await stack.workspace.removeStack(options.stage);
		for (const file of ["plan.json", "migrate.ts", "lambda", "lambda-entry.ts"])
			rmSync(join(directory, file), { recursive: true, force: true });
		rmSync(pulumiWorkDir(directory), { recursive: true, force: true });
	}
	if (whole) return footprint;
	for (const instance of prepared.owned) {
		if (!removedWithOwner(instance)) {
			log(
				`kept ${instance.kind} ${instance.name}: a resource of its own, removed separately in Telos Console`,
			);
			continue;
		}
		const where = `${instance.kind} ${instance.name} in ${options.stage}`;
		await destroyResource({
			root: options.root,
			host,
			project,
			// Its recorded owner: for one `previewHeld` adds, the same preview of another base.
			target: instance.owner,
			kind: instance.kind,
			name: instance.name,
			provider: options.materialize
				? await options.materialize(instance.provider, where)
				: ((await materializeProvider(instance.provider, {
						root: options.root,
						host,
						where,
					})) as Provider),
			readSecret: readStageSecret,
			withEnvironment: true,
			claim: newClaim("deploy"),
			takeOver: DEPLOY_TAKE_OVER,
			...(options.runner ? { runner: options.runner } : {}),
			log,
		});
		log(`removed ${instance.kind} ${instance.name}`);
	}
	return footprint;
}

/**
 * Forget the stage once it is torn down: only the preview record and
 * receipt read before the teardown are removed, so a deploy that completed
 * meanwhile keeps its own. Then its footprints, a preview's own secrets,
 * and its directory go. Superseded, it writes its `footprint` again, timed
 * now: it tore down after the deploy that completed meanwhile, whose
 * receipt (or record) is kept, and that deploy may have retired it, so
 * what runs there reads as uncertain until the target is deployed or
 * removed again.
 */
async function finishRemoval(
	options: DestroyStageOptions,
	prepared: PreparedRemoval,
	footprint: DeploymentFootprint | undefined,
	log: Log,
): Promise<DeploymentReceipt | undefined> {
	const { host, project, receipt, record, directory } = prepared;
	const outlived = async () => {
		if (footprint)
			await host.records.putFootprint(project, {
				...footprint,
				at: new Date().toISOString(),
			});
	};
	if (
		record &&
		!(await host.records.deletePreviewIfUnchanged(project, record)) &&
		(await host.records.getPreview(project, options.stage))
	) {
		await outlived();
		throw new Error(
			`Preview ${options.stage} changed while it was being removed: something else deployed or changed it meanwhile, so its record and receipt are kept. To finish, ${removePreviewAdvice(options.stage, removalRoute(prepared.loaded, record.environment))}.`,
		);
	}
	if (
		receipt
			? !(await host.records.deleteReceiptIfUnchanged(project, receipt))
			: (await host.records.getReceipt(project, options.stage)) !== undefined
	) {
		await outlived();
		throw new Error(
			`Superseded: ${options.stage} has a newer receipt than the one this removal began from (a deploy completed meanwhile), so its receipt is kept. Remove ${options.stage} again to finish.`,
		);
	}
	// Left behind, a footprint would say this removal did not complete.
	if (
		!(await retireResolvedFootprints(
			host,
			project,
			options.stage,
			prepared.began,
			log,
		))
	)
		throw new Error(retireFailure(options.stage));
	if (prepared.scope.target.kind === "preview") {
		// A preview's own secrets mean nothing once it is gone.
		const own = await host.secrets.list(project, options.stage);
		for (const name of own)
			await host.secrets.unset(project, options.stage, name);
		if (own.length > 0)
			log(`removed preview secret(s) ${own.join(", ")} from ${host.name} host`);
		rmSync(directory, { recursive: true, force: true });
	} else if (existsSync(directory) && readdirSync(directory).length === 0) {
		rmSync(directory, { recursive: true, force: true });
	}
	return receipt;
}

/** Why a removal that tore everything down still did not finish. */
function retireFailure(stage: string): string {
	return `${stage} is torn down, but what its removal and earlier attempts recorded could not be removed (see the log). Remove ${stage} again to finish.`;
}

/**
 * The instances removed with `target`: those it holds (`heldBy`), and for
 * a preview, any filed under its name made for the same preview of another
 * base (a preview blocked for repair, see `previewRepairProblem`), so
 * removing it leaves nothing of it behind.
 */
function previewHeld(
	instances: readonly ResourceRecord[],
	target: Target,
): readonly ResourceRecord[] {
	const held = instancesOf(instances, target);
	if (target.kind !== "preview") return held;
	const misfiled = instances.filter(
		(instance) =>
			instance.owner.kind === "preview" &&
			instance.owner.name === target.name &&
			!sameTarget(instance.owner, target),
	);
	return [...held, ...misfiled];
}
