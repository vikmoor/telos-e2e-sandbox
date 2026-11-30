import type { Host } from "./host.ts";
import {
	publishGeneration,
	removeAccessOf,
	retireAccess,
	sealAccessGeneration,
} from "./resource-access.ts";
import {
	type DatabaseAccess,
	type EnvironmentInstanceRef,
	EXTERNAL_PROVIDER,
	type ExternalInstance,
	ownerProblem,
	type ResourceInstanceRef,
	resourceNameProblem,
	workedOnElsewhere,
} from "./resources.ts";
import {
	environmentNameProblem,
	type Target,
	targetLabel,
	targetStage,
} from "./targets.ts";

/** Why a string cannot be a Postgres connection URL, or undefined when it can. */
export function databaseUrlProblem(value: string): string | undefined {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return "Enter a connection URL such as postgres://user:password@host:5432/database.";
	}
	if (url.protocol !== "postgres:" && url.protocol !== "postgresql:")
		return "The connection URL must start with postgres:// or postgresql://.";
	if (!url.hostname || url.pathname.length <= 1)
		return "The connection URL must name a host and a database.";
	return undefined;
}

/** Why `owner` cannot hold an external database: only an environment can; a preview uses its base's. */
export function externalOwnerProblem(owner: Target): string | undefined {
	return owner.kind === "environment"
		? undefined
		: `${targetLabel(owner)} cannot hold an external database: a preview's resources are copies of its base environment's, and it uses ${owner.environment}'s external database. Record it in ${owner.environment}.`;
}

/** `ref` as an environment's instance, which an external database must be; refused (`externalOwnerProblem`) for a preview's. */
export function externalDatabaseRef<T extends ResourceInstanceRef>(
	ref: T,
): T & EnvironmentInstanceRef {
	const problem = externalOwnerProblem(ref.owner);
	if (problem) throw new Error(problem);
	return ref as T & EnvironmentInstanceRef;
}

/**
 * What recording an external database expects to find: `new`, no record
 * yet (a first recording); `existing`, an external one already recorded
 * (its URL replaced); `either`, whichever is there.
 */
export type AdoptExpectation = "new" | "existing" | "either";

/**
 * Record an external database as an environment's resource, or give one
 * already recorded new access. Nothing is created. One Telos created is
 * never turned into one. The access is sealed first, then the record is
 * published conditionally on the record these checks read
 * (`publishGeneration`), so of two writers one wins; the previous
 * generation goes once the new record is on file.
 */
export async function adoptExternalResource(
	host: Host,
	project: string,
	target: EnvironmentInstanceRef & { readonly access: DatabaseAccess },
	now: Date = new Date(),
	expect: AdoptExpectation = "either",
): Promise<ExternalInstance> {
	const ownerKind = externalOwnerProblem(target.owner);
	if (ownerKind) throw new Error(ownerKind);
	const nameProblem = resourceNameProblem(target.name);
	if (nameProblem) throw new Error(nameProblem);
	for (const url of [target.access.url, target.access.directUrl])
		if (url !== undefined) {
			const problem = databaseUrlProblem(url);
			if (problem) throw new Error(problem);
		}
	const stage = targetStage(target.owner);
	const existing = await host.records.getResource(
		project,
		stage,
		target.kind,
		target.name,
	);
	if (!existing) {
		const problem = environmentNameProblem(
			stage,
			await host.records.listPreviews(project),
		);
		if (problem) throw new Error(problem);
	}
	const mismatch = existing && ownerProblem(existing, target.owner);
	if (mismatch) throw new Error(mismatch);
	if (existing?.source === "telos")
		throw new Error(
			`${target.kind} ${target.name} already exists in ${stage} and was created by Telos. Delete it first, or use another name.`,
		);
	if (existing && expect === "new")
		throw new Error(
			`${target.kind} ${target.name} was recorded in ${stage} in the meantime. Replace its connection URL instead.`,
		);
	if (!existing && expect === "existing")
		throw new Error(
			`${target.kind} ${target.name} is no longer recorded in ${stage}, so there is no connection URL to replace. Add it again.`,
		);
	const ref: ResourceInstanceRef = {
		kind: target.kind,
		name: target.name,
		owner: target.owner,
	};
	const generation = await sealAccessGeneration(
		host,
		project,
		ref,
		target.access,
		now,
	);
	const at = now.toISOString();
	const instance: ExternalInstance = {
		kind: target.kind,
		name: target.name,
		owner: target.owner,
		source: "external",
		provider: { [EXTERNAL_PROVIDER]: {} },
		status: "ready",
		createdAt: existing?.createdAt ?? at,
		updatedAt: at,
		// Enough to tell two apart on a page; never the credentials.
		details: { host: new URL(target.access.url).hostname },
		generation,
	};
	// Refused, the committed record and its access stay as they were; unknown, the new access is kept too.
	if (
		!(await publishGeneration(host, project, instance, () =>
			host.records.putResourceIfUnchanged(project, instance, existing),
		))
	)
		throw new Error(workedOnElsewhere(target));
	await retireAccess(host, project, existing, instance);
	return instance;
}

/** The external database on record for `target`, refused unless `target.owner` owns one. */
export async function externalRecord(
	host: Host,
	project: string,
	target: ResourceInstanceRef,
): Promise<ExternalInstance> {
	const stage = targetStage(target.owner);
	const existing = await host.records.getResource(
		project,
		stage,
		target.kind,
		target.name,
	);
	if (!existing)
		throw new Error(`There is no ${target.kind} ${target.name} in ${stage}.`);
	const problem = ownerProblem(existing, target.owner);
	if (problem) throw new Error(problem);
	if (existing.source === "telos")
		throw new Error(
			`${target.kind} ${target.name} in ${stage} was created by Telos; it is deleted, not forgotten.`,
		);
	return existing;
}

/**
 * Forget an external database: its record goes (conditionally on the
 * record as read), then the access that record named; the database itself
 * is left alone. Whether anything still uses it is the caller's to ask
 * first (`instanceDeletionProblems`).
 */
export async function forgetExternalResource(
	host: Host,
	project: string,
	instance: ExternalInstance,
): Promise<ExternalInstance> {
	if (!(await host.records.deleteResourceIfUnchanged(project, instance)))
		throw new Error(workedOnElsewhere(instance));
	await removeAccessOf(host, project, instance);
	return instance;
}
