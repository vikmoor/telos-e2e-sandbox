import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ApplicationCatalog } from "@telos/compiler";
import {
	type BuildManifest,
	type DeploymentPlan,
	type DeploymentReceipt,
	type DnsProvider,
	type EnvironmentConfig,
	type Host,
	type Provider,
	type ProviderSummary,
	retireFootprints,
	type StageShape,
	sameReceipt,
	type TelosConfig,
	targetStage,
} from "telos/platform";
import { stageDirectory } from "./local-host.ts";
import { type Assignment, assignProviders, sliceFor } from "./program.ts";
import { stageConfig } from "./scope.ts";

/** Join the catalog and the build into one provider-neutral plan for a stage. */
export function planDeployment(
	catalog: ApplicationCatalog,
	build: BuildManifest,
	stage: string,
): DeploymentPlan {
	if (build.catalogFingerprint !== catalog.fingerprint) {
		throw new Error(
			`The build (catalog ${build.catalogFingerprint.slice(0, 12)}) does not match the current catalog (${catalog.fingerprint.slice(0, 12)}). Run \`telos build\` again.`,
		);
	}
	const hasEvents = catalog.databases?.some((database) => database.events);
	const modules = catalog.modules ?? [];
	const registeredSchedules = modules.flatMap(
		(module) => module.schedules ?? [],
	);
	const runtimes = build.runtimes.map((runtime, index) => {
		const ownedModules = modules.filter((module) =>
			runtime.modules.includes(module.name),
		);
		const subscriptions = ownedModules.flatMap(
			(module) => module.subscriptions?.map(({ name }) => name) ?? [],
		);
		const schedules = registeredSchedules
			.filter(({ operation }) =>
				runtime.modules.includes(operation.split(".")[0] ?? ""),
			)
			.map(({ id }) => id);
		const mailers = ownedModules.flatMap((module) => module.mailers ?? []);
		return {
			...runtime,
			...(hasEvents && (index === 0 || subscriptions.length)
				? { eventWorker: true as const }
				: {}),
			...(subscriptions.length ? { subscriptions } : {}),
			...(schedules.length ? { schedules } : {}),
			...(mailers.length ? { mailers } : {}),
			routes: catalog.routes.filter((route) =>
				runtime.modules.includes(route.address.split(".")[0] ?? ""),
			),
		};
	});
	const primary = runtimes[0];
	if (!primary) throw new Error("The build has no runtimes.");
	return {
		version: 1,
		application: catalog.application,
		stage,
		catalogFingerprint: catalog.fingerprint,
		runtimes,
		...(build.files ? { files: build.files } : {}),
		databases: build.databases,
		...(build.buckets ? { buckets: build.buckets } : {}),
		...(build.caches ? { caches: build.caches } : {}),
		secrets: catalog.secrets,
		webApps: build.webApps.map((app) => ({ ...app, runtime: primary.name })),
	};
}

/** The stage's main provider: the one that serves it locally and takes every kind not handed elsewhere. */
export function providerFor(config: TelosConfig, stage: string): Provider {
	return stageConfig(config, stage).provider;
}

/** Every secret a stage needs: the app's declared secrets plus what each assigned provider asks for about its slice. */
export function requiredSecrets(
	shape: StageShape,
	assignments: readonly Assignment[],
	dns?: DnsProvider,
): readonly string[] {
	return [
		...new Set([
			...shape.secrets,
			...assignments.flatMap(
				(assignment) =>
					assignment.provider.requiredSecrets?.(sliceFor(shape, assignment)) ??
					[],
			),
			...(dns?.requiredSecrets ?? []),
		]),
	].sort();
}

/** Each provider a stage uses, what it realizes, and what it asks for: the receipt's account of the stage's providers. */
export function stageProviders(
	entry: EnvironmentConfig,
	shape: StageShape,
): readonly ProviderSummary[] {
	return assignProviders(entry, shape).map((assignment) => ({
		name: assignment.provider.name,
		main: assignment.main,
		kinds: assignment.kinds,
		requiredSecrets: [
			...(assignment.provider.requiredSecrets?.(sliceFor(shape, assignment)) ??
				[]),
		].sort(),
	}));
}

/** The stage shape from a catalog, for questions asked before a build exists. */
export function stageShape(
	catalog: ApplicationCatalog,
	stage: string,
): StageShape {
	return {
		application: catalog.application,
		stage,
		runtimes: catalog.layout.runtimes.map((runtime) => ({
			name: runtime.name,
		})),
		databases: catalog.databases.map((database) => ({ name: database.name })),
		...(catalog.buckets
			? { buckets: catalog.buckets.map((name) => ({ name })) }
			: {}),
		...(catalog.caches
			? { caches: catalog.caches.map((name) => ({ name })) }
			: {}),
		webApps: catalog.webApps.map((app) => ({ name: app.name })),
		secrets: catalog.secrets,
	};
}

/** A stage realized by one provider's `deploy`, outside Pulumi. */
export function wholeStageProvider(
	assignments: readonly Assignment[],
): Provider | undefined {
	const [only] = assignments;
	if (
		assignments.length === 1 &&
		only &&
		only.provider.deploy &&
		!only.provider.realize
	)
		return only.provider;
	for (const assignment of assignments) {
		if (!assignment.provider.realize) {
			throw new Error(
				`Provider "${assignment.provider.name}" realizes a whole stage by itself and cannot be combined with other providers.`,
			);
		}
	}
	return undefined;
}

/**
 * Retire the footprints a completed deploy or teardown resolves, trying
 * once more when the first try fails; whether they were. A failure is
 * logged, not thrown: a deploy's receipt already resolves them, and the
 * next deploy or teardown removes them. A removal, which leaves no receipt
 * to resolve them, fails on false (`destroyStage`).
 */
export async function retireResolvedFootprints(
	host: Host,
	project: string,
	stage: string,
	through: string,
	log: (message: string) => void,
): Promise<boolean> {
	for (const last of [false, true])
		try {
			await retireFootprints(host.records, project, stage, through);
			return true;
		} catch (error) {
			if (last)
				log(
					`could not remove what earlier attempts recorded for ${stage}: ${(error as Error).message}`,
				);
		}
	return false;
}

/**
 * Throw unless the attempt is still current, read just before it changes
 * anything: the stage's receipt is still `before` (the one read when it
 * began) and its own footprint is still on record. Either changes only
 * when a later deploy or removal of the target completed (publishing or
 * removing the receipt and retiring this footprint), as when a console
 * build outlives a run already marked failed. A build already past this
 * check can still apply after a later deploy completes: this narrows that
 * window, it does not close it.
 */
export async function assertAttemptCurrent(
	host: Host,
	project: string,
	stage: string,
	before: DeploymentReceipt | undefined,
	attempt: string,
	what: "deploy" | "removal",
): Promise<void> {
	const receipt = await host.records.getReceipt(project, stage);
	const unchanged =
		receipt && before ? sameReceipt(receipt, before) : receipt === before;
	const footprinted = (await host.records.listFootprints(project)).some(
		(footprint) =>
			footprint.attempt === attempt && targetStage(footprint.target) === stage,
	);
	if (!unchanged || !footprinted)
		throw new Error(
			`Stopped: a later deploy or removal of ${stage} completed since this ${what} (${attempt}) began, so this ${what} changed nothing. ${what === "deploy" ? "Deploy" : "Remove"} ${stage} again if it is still wanted.`,
		);
}

export function readPlan(
	root: string,
	stage: string,
): DeploymentPlan | undefined {
	const path = join(stageDirectory(root, stage), "plan.json");
	return existsSync(path)
		? (JSON.parse(readFileSync(path, "utf8")) as DeploymentPlan)
		: undefined;
}
