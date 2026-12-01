import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mediaSegment } from "../media/index.ts";
import {
	boundedBytes,
	ensureRendition,
	renditionContentType,
} from "../media/render.ts";
import type { TenantBinding } from "../web/delivery.ts";
import { endpoint } from "./paths.ts";
import { load, type Stored, stagingKey } from "./records.ts";
import { type FileStorage, privateCache, secretHash } from "./storage.ts";
import { fileRequest } from "./trace.ts";
import type { FileCollectionRoute, FileRenditions } from "./types.ts";

const missing = () =>
	new Response(null, {
		status: 404,
		headers: { "cache-control": privateCache },
	});
const appGroup = (group: string, preset: string) =>
	[group, preset].every((part) => mediaSegment.test(part));

async function readObject(
	store: FileStorage,
	key: string,
	type: string,
	request: Request,
) {
	const response = await store.read(key, request);
	const headers = new Headers(response.headers);
	headers.set("cache-control", privateCache);
	headers.set("x-content-type-options", "nosniff");
	headers.set("content-type", type);
	if (type === "application/pdf")
		headers.set("content-disposition", "attachment");
	return new Response(response.body, { status: response.status, headers });
}

export async function variant(
	store: FileStorage,
	record: Stored,
	groups: FileRenditions,
	group: string,
	preset: string,
) {
	if (
		record.status !== "ready" ||
		!record.original ||
		!appGroup(group, preset) ||
		!Object.hasOwn(groups, group)
	)
		return;
	const definition = groups[group];
	if (
		!definition ||
		!Object.hasOwn(definition.presets, preset) ||
		(definition.kind === "pdf") !== (record.contentType === "application/pdf")
	)
		return;
	let writtenKey: string | undefined;
	const key = await ensureRendition(
		{ sourceKey: record.original, definition, preset },
		{
			version: async (key) => (await store.metadata(key))?.version,
			read: (key) => store.read(key),
			write: async (key, bytes) => {
				await store.put(key, bytes, renditionContentType(key), "*");
				writtenKey = key;
			},
		},
	);
	const storedKey = key ?? writtenKey;
	if (storedKey && (await load(store, record.id))?.data.status === "deleted") {
		await store.remove(storedKey);
		return;
	}
	return key;
}

function allowed(
	route: FileCollectionRoute,
	data: Stored | undefined,
	binding?: TenantBinding,
): data is Stored & { status: "ready"; original: string } {
	if (
		!data ||
		data.status !== "ready" ||
		!data.original ||
		data.collection !== route.collection ||
		!data.publication
	)
		return false;
	if (route.scope === "application")
		return data.orgId === null && data.publication.kind === "application";
	return Boolean(
		binding &&
			binding.orgId === data.orgId &&
			(data.publication.kind === "tenant" ||
				(data.publication.kind === "sites" &&
					data.publication.siteIds.includes(binding.siteId))),
	);
}

export async function deliverFile(
	store: FileStorage,
	route: FileCollectionRoute,
	parts: readonly string[],
	request: Request,
	binding?: TenantBinding,
	mode: "serve" | "probe" | "redirect" = "serve",
) {
	return fileRequest(store, request, "download", route.collection, (storage) =>
		serveFile(storage, route, parts, request, binding, mode),
	);
}
async function serveFile(
	store: FileStorage,
	route: FileCollectionRoute,
	parts: readonly string[],
	request: Request,
	binding?: TenantBinding,
	mode: "serve" | "probe" | "redirect" = "serve",
) {
	if (request.method !== "GET" && request.method !== "HEAD")
		return new Response(null, { status: 405 });
	const [id, group, preset] = parts;
	if (!id || (parts.length !== 1 && (parts.length !== 3 || !group || !preset)))
		return missing();
	const file = (await load(store, id))?.data;
	if (!allowed(route, file, binding)) return missing();
	const key =
		group && preset
			? await variant(store, file, route.renditions, group, preset)
			: file.original;
	if (!key || !allowed(route, (await load(store, id))?.data, binding))
		return missing();
	if (mode !== "serve" && store.signRead) {
		const location = await store.signRead(key, request.method, 60);
		return new Response(null, {
			status: mode === "probe" ? 204 : 307,
			headers: {
				[mode === "probe" ? "x-telos-object" : "location"]: location,
				"cache-control": privateCache,
			},
		});
	}
	return readObject(
		store,
		key,
		group ? renditionContentType(key) : file.contentType,
		request,
	);
}

export async function previewSignature(store: FileStorage, payload: string) {
	const key = "records/.preview-key";
	let response = await store.read(key);
	if (response.status === 404) {
		await store.put(key, randomBytes(32), "application/octet-stream", "*");
		response = await store.read(key);
	}
	if (!response.ok)
		throw new Error("Cannot initialize private preview signing.");
	return createHmac("sha256", Buffer.from(await response.arrayBuffer()))
		.update(payload)
		.digest("hex");
}

function equal(left: string, right: string) {
	return (
		left.length === right.length &&
		timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"))
	);
}

export function fileHttp(
	store: FileStorage,
	collections: readonly {
		name: string;
		delivery(pattern: string): FileCollectionRoute;
	}[],
) {
	const routes = new Map(
		collections.map((collection) => [
			collection.name,
			collection.delivery("/files/*"),
		]),
	);
	return async (request: Request): Promise<Response | undefined> => {
		const url = new URL(request.url);
		// The API prefix is stripped by a web app. The standalone runtime also accepts its default prefix.
		const path = url.pathname.startsWith("/api/")
			? url.pathname.slice(4)
			: url.pathname;
		if (path !== endpoint && !path.startsWith(`${endpoint}/`)) return;
		const [action, id, token, ...extra] = path
			.slice(endpoint.length + 1)
			.split("/");
		const operation =
			action === "upload"
				? "upload"
				: action === "public" || action === "read"
					? "download"
					: "unknown";
		return fileRequest(
			store,
			request,
			operation,
			action === "public" && id ? routes.get(id)?.collection : undefined,
			async (store, setCollection) => {
				if (!id) return missing();
				if (action === "public") {
					const route = routes.get(id);
					return route?.scope === "application"
						? serveFile(
								store,
								route,
								token ? [token, ...extra] : [],
								request,
								undefined,
								store.signRead ? "redirect" : "serve",
							)
						: missing();
				}
				if (
					action === "upload" &&
					!store.signUpload &&
					request.method === "PUT" &&
					token &&
					!extra.length
				) {
					const current = (await load(store, id))?.data;
					if (current && routes.has(current.collection))
						setCollection(current.collection);
					if (
						current?.status !== "processing" ||
						current.uploadUntil <= Date.now() ||
						current.lease ||
						!current.uploadSecret ||
						current.uploadSecret !== secretHash(token)
					)
						return missing();
					if (request.headers.get("content-type") !== current.declaredType)
						return new Response(null, { status: 415 });
					let bytes: Buffer;
					try {
						bytes = await boundedBytes(request, current.maxBytes);
					} catch {
						return new Response(null, { status: 413 });
					}
					if (!bytes.length) return new Response(null, { status: 400 });
					const inserted = await store.put(
						stagingKey(id),
						bytes,
						current.declaredType,
						"*",
					);
					const latest = (await load(store, id))?.data;
					if (latest?.status !== "processing")
						await store.remove(stagingKey(id));
					return new Response(null, {
						status: inserted ? 204 : 409,
						headers: { "cache-control": privateCache },
					});
				}
				if (
					action === "read" &&
					!store.signRead &&
					(request.method === "GET" || request.method === "HEAD") &&
					token
				) {
					const until = Number(url.searchParams.get("until"));
					if (
						!Number.isSafeInteger(until) ||
						until <= Date.now() ||
						!/^[a-f0-9]{64}$/u.test(token)
					)
						return missing();
					const file = (await load(store, id))?.data;
					if (file && routes.has(file.collection))
						setCollection(file.collection);
					if (file?.status !== "ready" || !file.original) return missing();
					const [group, preset] = extra;
					if (
						extra.length &&
						(extra.length !== 2 ||
							!group ||
							!preset ||
							!appGroup(group, preset))
					)
						return missing();
					if (
						!equal(
							token,
							await previewSignature(store, JSON.stringify([id, until, extra])),
						)
					)
						return missing();
					const route = routes.get(file.collection);
					const key =
						group && preset && route
							? await variant(store, file, route.renditions, group, preset)
							: extra.length
								? undefined
								: file.original;
					if (!key || until <= Date.now()) return missing();
					return readObject(
						store,
						key,
						group ? renditionContentType(key) : file.contentType,
						request,
					);
				}
				return missing();
			},
		);
	};
}
