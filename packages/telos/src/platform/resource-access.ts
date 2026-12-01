import type { Host } from "./host.ts";
import { sameRecord } from "./resource-records.ts";
import {
	instanceStage,
	isResourceKind,
	type ResourceAccess,
	type ResourceInstanceRef,
	type ResourceKind,
	type ResourceRecord,
} from "./resources.ts";
import { type Target, targetStage } from "./targets.ts";

/**
 * The secret stage, under a project, holding every sealed access
 * generation, one secret each (`generationSecretName`). A generation is
 * written once and never changed; a record names the one it was committed
 * with. Reserved: no environment name starts with `_`.
 */
export const RESOURCE_ACCESS_STAGE = "_resource-connections";

/** The secret one generation of an instance's access is kept under. Stage, kind, and resource names hold no dots. */
export function generationSecretName(
	instance: { readonly kind: ResourceKind; readonly name: string },
	stage: string,
	generation: string,
): string {
	return `${stage}.${instance.kind}.${instance.name}.${generation}`;
}

/** The instance and generation a generation secret's name says. */
function parseGenerationSecretName(name: string):
	| {
			readonly stage: string;
			readonly kind: ResourceKind;
			readonly name: string;
			readonly generation: string;
	  }
	| undefined {
	const parts = name.split(".");
	if (parts.length !== 4) return undefined;
	const [stage, kind, resource, generation] = parts as [
		string,
		string,
		string,
		string,
	];
	if (!isResourceKind(kind)) return undefined;
	return { stage, kind, name: resource, generation };
}

function parseAccess(
	kind: ResourceKind,
	raw: string | undefined,
): (ResourceAccess & { readonly sealedAt?: string }) | undefined {
	if (!raw) return undefined;
	const parsed = JSON.parse(raw) as Record<string, unknown> | null;
	if (!parsed || typeof parsed !== "object") return undefined;
	const time =
		typeof parsed.sealedAt === "string" ? { sealedAt: parsed.sealedAt } : {};
	if (kind === "bucket") {
		if (
			parsed.kind !== "s3" ||
			typeof parsed.bucket !== "string" ||
			typeof parsed.region !== "string" ||
			typeof parsed.accountId !== "string" ||
			!/^\d{12}$/u.test(parsed.accountId)
		)
			return undefined;
		return {
			kind: "s3",
			bucket: parsed.bucket,
			region: parsed.region,
			accountId: parsed.accountId,
			...time,
		};
	}
	if (kind === "cache") {
		if (
			parsed.kind !== "upstash" ||
			typeof parsed.url !== "string" ||
			typeof parsed.token !== "string"
		)
			return undefined;
		return { kind: "upstash", url: parsed.url, token: parsed.token, ...time };
	}
	if (parsed.kind !== undefined) return undefined;
	if (typeof parsed.url !== "string") return undefined;
	return {
		url: parsed.url,
		...(typeof parsed.directUrl === "string"
			? { directUrl: parsed.directUrl }
			: {}),
		...time,
	};
}

/**
 * Seal a new generation of an instance's access and return its id. Nothing
 * reads it until a record naming it is written (`publishGeneration`); one
 * no record names is swept (`sweepAccessGenerations`).
 */
export async function sealAccessGeneration(
	host: Host,
	project: string,
	instance: ResourceInstanceRef,
	access: ResourceAccess,
	now: Date = new Date(),
): Promise<string> {
	const generation = crypto.randomUUID().replaceAll("-", "");
	const sealed = parseAccess(
		instance.kind,
		JSON.stringify({ ...access, sealedAt: now.toISOString() }),
	);
	if (!sealed)
		throw new Error(`Invalid access for ${instance.kind} ${instance.name}.`);
	await host.secrets.set(
		project,
		RESOURCE_ACCESS_STAGE,
		generationSecretName(instance, targetStage(instance.owner), generation),
		JSON.stringify(sealed),
	);
	return generation;
}

/** What locates a record's access: the instance, and the generation it was committed with, if any. */
type AccessHolder = {
	readonly kind: ResourceKind;
	readonly name: string;
	readonly owner: Target;
	readonly generation?: string;
};

/** The access a record was committed with: the generation it names, if any. */
export async function accessOf(
	host: Pick<Host, "secrets">,
	project: string,
	record: AccessHolder,
): Promise<ResourceAccess | undefined> {
	if (!record.generation) return undefined;
	const raw = await host.secrets.get(
		project,
		RESOURCE_ACCESS_STAGE,
		generationSecretName(record, instanceStage(record), record.generation),
	);
	const parsed = parseAccess(record.kind, raw);
	if (!parsed) return undefined;
	const { sealedAt: _sealedAt, ...access } = parsed;
	return access;
}

/**
 * The record on file for `ref` and the access it was committed with, read
 * again if the record changed in between, so the two always belong together.
 */
export async function readCommittedAccess(
	host: Host,
	project: string,
	ref: ResourceInstanceRef,
): Promise<
	| {
			readonly record: ResourceRecord;
			readonly access: ResourceAccess | undefined;
	  }
	| undefined
> {
	const read = () =>
		host.records.getResource(
			project,
			targetStage(ref.owner),
			ref.kind,
			ref.name,
		);
	let record = await read();
	for (let attempt = 0; record && attempt < 3; attempt++) {
		const access = await accessOf(host, project, record);
		if (access) return { record, access };
		const again = await read();
		if (sameRecord(again, record)) return { record, access: undefined };
		record = again;
	}
	return record ? { record, access: undefined } : undefined;
}

/** Remove the generation a record names, and only that one, so an old record's removal never touches a newer one's access. */
export async function removeAccessOf(
	host: Pick<Host, "secrets">,
	project: string,
	record: AccessHolder,
): Promise<void> {
	if (!record.generation) return;
	await host.secrets.unset(
		project,
		RESOURCE_ACCESS_STAGE,
		generationSecretName(record, instanceStage(record), record.generation),
	);
}

/** How long a generation no record names may stay: an operation seals it just before it publishes it. */
export const UNPUBLISHED_GENERATION_MS = 3_600_000;

/**
 * Remove the project's sealed generations that no record names, once older
 * than `UNPUBLISHED_GENERATION_MS`. With `only`, that instance's alone.
 */
export async function sweepAccessGenerations(
	host: Host,
	project: string,
	now: Date = new Date(),
	only?: ResourceInstanceRef,
): Promise<readonly string[]> {
	const cutoff = now.getTime() - UNPUBLISHED_GENERATION_MS;
	const records = new Map<string, Promise<ResourceRecord | undefined>>();
	const removed: string[] = [];
	for (const name of await host.secrets.list(project, RESOURCE_ACCESS_STAGE)) {
		const parsed = parseGenerationSecretName(name);
		if (!parsed) continue;
		if (
			only &&
			(parsed.stage !== targetStage(only.owner) ||
				parsed.kind !== only.kind ||
				parsed.name !== only.name)
		)
			continue;
		const key = `${parsed.stage}/${parsed.kind}.${parsed.name}`;
		if (!records.has(key))
			records.set(
				key,
				host.records.getResource(
					project,
					parsed.stage,
					parsed.kind,
					parsed.name,
				),
			);
		const record = await records.get(key);
		if (record?.generation === parsed.generation) continue;
		const sealedAt = parseAccess(
			parsed.kind,
			await host.secrets.get(project, RESOURCE_ACCESS_STAGE, name),
		)?.sealedAt;
		if (sealedAt && Date.parse(sealedAt) > cutoff) continue;
		await host.secrets.unset(project, RESOURCE_ACCESS_STAGE, name);
		removed.push(name);
	}
	return removed;
}

/**
 * Publish a record naming a freshly sealed generation with `write` (a
 * conditional write of it), and settle what became of the generation. An
 * outcome that is unknown is never taken for one that did not happen:
 *
 * - `write` answers true: published.
 * - Otherwise (it answered false, or threw) the record on file is read:
 *   naming the generation, the write committed (an answer was lost, or an
 *   SDK retry of the committed write failed its own condition), and it is
 *   published.
 * - Naming another, after `write` answered false: it lost. Nothing is in
 *   flight that could still name the generation, so it is removed, and
 *   false says so.
 * - Naming another after `write` threw, or the read failing: unknown. The
 *   error is thrown and the generation kept; once no record names it,
 *   `sweepAccessGenerations` collects it.
 */
export async function publishGeneration(
	host: Pick<Host, "records" | "secrets">,
	project: string,
	record: AccessHolder & { readonly generation: string },
	write: () => Promise<boolean>,
): Promise<boolean> {
	let failure: { readonly error: unknown } | undefined;
	try {
		if (await write()) return true;
	} catch (error) {
		failure = { error };
	}
	let current: ResourceRecord | undefined;
	try {
		current = await host.records.getResource(
			project,
			instanceStage(record),
			record.kind,
			record.name,
		);
	} catch (error) {
		throw failure
			? failure.error
			: new Error(
					`Could not establish whether ${record.kind} ${record.name} was recorded (${(error as Error).message}). Its access is kept until it is shown that no record names it.`,
				);
	}
	if (current?.generation === record.generation) return true;
	if (failure) throw failure.error;
	await removeAccessOf(host, project, record).catch(() => undefined);
	return false;
}

/** After `published` replaced `previous` on file, remove the previous access when it differs; a failure leaves it for the sweep. */
export async function retireAccess(
	host: Host,
	project: string,
	previous: ResourceRecord | undefined,
	published: { readonly generation?: string },
): Promise<void> {
	if (!previous || previous.generation === published.generation) return;
	try {
		await removeAccessOf(host, project, previous);
	} catch {
		/* Left for `sweepAccessGenerations`. */
	}
}
