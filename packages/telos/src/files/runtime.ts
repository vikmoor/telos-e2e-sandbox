import { randomBytes } from "node:crypto";
import { mediaSegment } from "../media/index.ts";
import { boundedBytes } from "../media/render.ts";
import { runtimeSpan } from "../trace/index.ts";
import { previewSignature, variant } from "./delivery.ts";
import { apiPath } from "./paths.ts";
import {
	filePrefix,
	load,
	newId,
	originalKey,
	type Stored,
	save,
	snapshotKey,
	stagingKey,
	view,
} from "./records.ts";
import {
	type FileStorage,
	secretHash,
	storageFromEnvironment,
} from "./storage.ts";
import { tracedStorage } from "./trace.ts";
import type {
	BrowserUpload,
	CollectionHandle,
	FileCollection,
	FileContentType,
	FileRecord,
	FileRenditions,
	FileScope,
	PublicationGrant,
} from "./types.ts";
import { matchesContentType } from "./validate.ts";

export { deliverFile, fileHttp } from "./delivery.ts";
export { storageFromEnvironment } from "./storage.ts";

const minute = 60_000;
const retention = 24 * 60 * minute;
const leaseTime = 2 * minute;
function expiry(seconds: number, max: number) {
	if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > max)
		throw new Error(
			`Expiry must be a whole number from 1 through ${max} seconds.`,
		);
	return seconds;
}

function cleanName(filename: string) {
	if (
		typeof filename !== "string" ||
		!filename.trim() ||
		filename.length > 255 ||
		/[/\\\p{Cc}]/u.test(filename)
	)
		throw new Error("Invalid filename.");
	return filename;
}

async function cleanBytes(store: FileStorage, id: string, keepStaging = false) {
	for await (const key of store.list(filePrefix(id))) await store.remove(key);
	if (!keepStaging) await store.remove(stagingKey(id));
}

export async function collectionHandle<
	Scope extends FileScope,
	Groups extends FileRenditions,
>(
	collection: FileCollection<Scope, Groups>,
	orgId?: string,
	boundStorage?: FileStorage,
): Promise<CollectionHandle<Scope, Groups>> {
	const binding = boundStorage ?? (await storageFromEnvironment());
	if (!binding)
		throw new Error("File collections require a Telos file storage binding.");
	const store = tracedStorage(binding, { collection: collection.name });
	const { name, options } = collection;
	const tenant = options.scope === "tenant";
	if (
		tenant
			? typeof orgId !== "string" || !mediaSegment.test(orgId)
			: orgId !== undefined
	)
		throw new Error("Invalid file collection scope.");
	const owns = (data: Stored) =>
		data.collection === name && data.orgId === (orgId ?? null);
	async function own(id: string) {
		const loaded = await load(store, id);
		return loaded && owns(loaded.data) ? loaded : undefined;
	}
	function session(
		input: { filename: string; contentType: FileContentType },
		id: string,
		uploadUntil: number,
	): Stored {
		const limit =
			Object.hasOwn(options.accept, input.contentType) &&
			options.accept[input.contentType];
		if (!limit)
			throw new Error("Content type is not accepted by this collection.");
		return {
			id,
			collection: name,
			orgId: orgId ?? null,
			status: "processing",
			filename: cleanName(input.filename),
			declaredType: input.contentType,
			maxBytes: limit.maxBytes,
			uploadUntil,
			completeUntil: uploadUntil + retention,
			revision: newId(),
		};
	}

	async function reject(
		data: Stored,
		reason: Extract<FileRecord, { status: "rejected" }>["reason"],
		version: string,
		startBefore?: number,
	) {
		if (
			!(await save(
				store,
				{ ...data, status: "rejected", lease: undefined, reason },
				version,
				startBefore,
			))
		)
			return;
		await cleanBytes(store, data.id, Date.now() < data.uploadUntil);
	}

	async function complete(id: string): Promise<FileRecord | undefined> {
		const current = await own(id);
		if (!current) return;
		const { data, version } = current;
		if (
			data.status !== "processing" ||
			(data.lease && data.lease.until > Date.now())
		)
			return view(data);
		const fromLegacy = Boolean(data.adoption && options.legacy && store.legacy);
		if (data.completeUntil <= Date.now()) {
			await reject(data, "expired", version);
			const latest = await own(id);
			return latest && view(latest.data);
		}
		const snapshot = snapshotKey(id);
		if (
			!fromLegacy &&
			!(await store.metadata(snapshot)) &&
			!(await store.metadata(stagingKey(id)))
		)
			return view(data);
		const token = newId();
		if (
			!(await save(
				store,
				{ ...data, lease: { token, until: Date.now() + leaseTime } },
				version,
			))
		) {
			const latest = await own(id);
			return latest && view(latest.data);
		}
		const claim = await own(id);
		if (!claim || claim.data.lease?.token !== token)
			return claim && view(claim.data);
		const leaseDeadline = claim.data.lease.until;
		const candidate = originalKey(id, token);
		let candidateMayExist = false;
		let finalWriteUncertain = false;
		try {
			let response = await store.read(snapshot);
			if (response.status === 404) {
				const legacy = options.legacy;
				response =
					fromLegacy && legacy && data.adoption && store.legacy
						? await store.legacy(legacy.bucket, legacy.region, data.adoption)
						: await store.read(stagingKey(id));
				if (response.ok) {
					const bytes = await readBounded(response, data.maxBytes);
					if (!bytes) {
						await reject(data, "size", claim.version, leaseDeadline);
						return await get(id);
					}
					await store.put(snapshot, bytes, data.declaredType, "*");
					response = await store.read(snapshot);
				}
			}
			if (response.status === 404) {
				await save(store, { ...data, lease: undefined }, claim.version);
				return get(id);
			}
			if (!response.ok) throw new Error("Unable to read uploaded bytes.");
			let bytes = await readBounded(response, data.maxBytes);
			let reason: "size" | "type" | "processor" | undefined;
			if (!bytes) reason = "size";
			else if (!(await matchesContentType(bytes, data.declaredType)))
				reason = "type";
			else if (options.process) {
				try {
					const processed = await options.process({
						id,
						orgId: data.orgId,
						filename: data.filename,
						bytes,
						contentType: data.declaredType,
					});
					if (processed) bytes = Buffer.from(processed);
					if (
						!bytes.length ||
						bytes.length > data.maxBytes ||
						!(await matchesContentType(bytes, data.declaredType))
					)
						reason = "processor";
				} catch {
					reason = "processor";
				}
			}
			if (reason || !bytes) {
				await reject(data, reason ?? "size", claim.version, leaseDeadline);
			} else if (Date.now() < leaseDeadline) {
				candidateMayExist = true;
				if (
					!(await store.put(candidate, bytes, data.declaredType, "*")) &&
					!(await store.metadata(candidate))
				)
					throw new Error("Unable to store processed file.");
				finalWriteUncertain = true;
				const written = await save(
					store,
					{
						...data,
						status: "ready",
						contentType: data.declaredType,
						size: bytes.length,
						lease: undefined,
						publication: null,
						original: candidate,
					},
					claim.version,
					leaseDeadline,
				);
				// An SDK retry can report a conflict after an earlier request was
				// interrupted. Fence any request that could still be in flight.
				if (!written && (await own(id))?.version === claim.version)
					await save(store, { ...data, lease: undefined }, claim.version);
				finalWriteUncertain = !written;
			}
		} catch (error) {
			await save(store, { ...data, lease: undefined }, claim.version);
			throw error;
		} finally {
			const latest = await own(id);
			const state = latest?.data;
			// An interrupted write can still reference the candidate until its
			// claim version is fenced. Keep any candidate the record selected.
			if (
				candidateMayExist &&
				state?.original !== candidate &&
				(!finalWriteUncertain || latest?.version !== claim.version)
			)
				await store.remove(candidate);
			if (state && state.status !== "processing") {
				await store.remove(snapshot);
				if (Date.now() >= state.uploadUntil) await store.remove(stagingKey(id));
			}
		}
		return get(id);
	}

	async function get(id: string) {
		const current = await own(id);
		return current && view(current.data);
	}

	async function update(id: string, change: (data: Stored) => Stored) {
		for (;;) {
			const current = await own(id);
			if (!current) return;
			const next = change(current.data);
			if (next === current.data || (await save(store, next, current.version)))
				return view(next);
		}
	}

	return {
		beginUpload: (input) =>
			runtimeSpan(
				"file.collection",
				"beginUpload",
				async () => {
					const seconds = expiry(input.expiresIn ?? 300, 900);
					const uploadUntil = Date.now() + seconds * 1000;
					const data = session(input, newId(), uploadUntil);
					const secret = randomBytes(32).toString("hex");
					const uploadRequest: BrowserUpload = store.signUpload
						? await store.signUpload(
								stagingKey(data.id),
								data.declaredType,
								data.maxBytes,
								seconds,
							)
						: {
								method: "PUT",
								url: `${apiPath(input.apiPrefix)}/upload/${data.id}/${secret}`,
								headers: { "content-type": data.declaredType },
							};
					if (
						!(await save(
							store,
							{
								...data,
								uploadSecret: store.signUpload ? undefined : secretHash(secret),
							},
							"*",
						))
					)
						throw new Error("Unable to allocate file ID.");
					return {
						uploadId: data.id,
						expiresAt: new Date(uploadUntil).toISOString(),
						uploadRequest,
					};
				},
				{ collection: name },
			),
		completeUpload: (id) =>
			runtimeSpan("file.collection", "completeUpload", () => complete(id), {
				collection: name,
			}),
		get,
		temporaryUrl: (id, preview = {}) =>
			runtimeSpan(
				"file.collection",
				"temporaryUrl",
				async () => {
					const seconds = expiry(preview.expiresIn ?? 300, 900);
					const file = (await own(id))?.data;
					if (file?.status !== "ready" || !file.original) return;
					const selection = preview.rendition;
					const parts = selection ? [selection.group, selection.preset] : [];
					const key = selection
						? await variant(
								store,
								file,
								options.renditions ?? {},
								selection.group,
								selection.preset,
							)
						: file.original;
					if (!key || (await own(id))?.data.status !== "ready") return;
					const until = Date.now() + seconds * 1000;
					const signature = store.signRead
						? undefined
						: await previewSignature(store, JSON.stringify([id, until, parts]));
					const url = store.signRead
						? await store.signRead(key, "GET", seconds)
						: `${apiPath(preview.apiPrefix)}/read/${id}/${signature}${parts.map((part) => `/${part}`).join("")}?until=${until}`;
					return { url, expiresAt: new Date(until).toISOString() };
				},
				{ collection: name },
			),
		publicUrl: collection.publicUrl,
		renditionUrl: collection.renditionUrl,
		publish(id, ...grant) {
			let publication: PublicationGrant = { kind: "application" };
			if (tenant) {
				const selected = grant[0];
				if (selected?.kind === "tenant") publication = { kind: "tenant" };
				else if (
					selected?.kind === "sites" &&
					Array.isArray(selected.siteIds) &&
					selected.siteIds.length &&
					selected.siteIds.length <= 100 &&
					selected.siteIds.every(
						(site) => typeof site === "string" && mediaSegment.test(site),
					)
				) {
					publication = {
						kind: "sites",
						siteIds: [...new Set(selected.siteIds)].sort(),
					};
				} else
					throw new Error(
						"Tenant publication requires a tenant or site grant.",
					);
			}
			return update(id, (data) =>
				data.status === "ready" ? { ...data, publication } : data,
			);
		},
		unpublish: (id) =>
			update(id, (data) =>
				data.status === "ready" ? { ...data, publication: null } : data,
			),
		async delete(id) {
			const tombstone = await update(id, (data) =>
				data.status === "deleted"
					? data
					: { ...data, status: "deleted", lease: undefined },
			);
			if (tombstone) {
				await cleanBytes(store, id);
				await store.remove(snapshotKey(id));
			}
			return tombstone;
		},
		async adopt(input) {
			if (
				!tenant ||
				!options.legacy ||
				!store.legacy ||
				!mediaSegment.test(input.binaryId)
			)
				throw new Error(
					"Legacy adoption is unavailable or has an invalid binary ID.",
				);
			const key = `media/${orgId}/${input.binaryId}`;
			const id = secretHash(JSON.stringify([name, options.legacy.bucket, key]));
			const data = session(input, id, Date.now());
			await save(store, { ...data, adoption: key }, "*");
			const result = await complete(id);
			if (!result) throw new Error("Unable to read adoption record.");
			return result;
		},
		async cleanup() {
			let count = 0;
			for await (const key of store.list("records/")) {
				const current = await own(key.slice("records/".length));
				if (!current) continue;
				const { data, version } = current;
				if (data.status === "processing") {
					if (
						data.completeUntil > Date.now() ||
						(data.lease && data.lease.until > Date.now())
					)
						continue;
					await reject(data, "expired", version);
					const latest = (await own(data.id))?.data;
					if (latest?.status !== "rejected") continue;
				}
				if (data.uploadUntil <= Date.now())
					await store.remove(stagingKey(data.id));
				await store.remove(snapshotKey(data.id));
				if (data.status === "ready") {
					for await (const object of store.list(filePrefix(data.id))) {
						if (
							object !== data.original &&
							!object.startsWith(`${data.original}/`)
						)
							await store.remove(object);
					}
				} else {
					await cleanBytes(store, data.id, data.uploadUntil > Date.now());
				}
				count++;
			}
			return count;
		},
	};
}

async function readBounded(response: Response, limit: number) {
	try {
		const bytes = await boundedBytes(response, limit);
		return bytes.length ? bytes : undefined;
	} catch (error) {
		if (
			error instanceof Error &&
			error.message === "Rendition byte limit exceeded."
		)
			return;
		throw error;
	}
}
