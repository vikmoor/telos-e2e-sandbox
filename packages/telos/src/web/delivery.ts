import type { FileCollectionRoute } from "../files/types.ts";
import {
	type Renditions,
	renditionFormat,
	validateRenditions,
} from "../media/index.ts";
import type { RenditionJob } from "../media/render.ts";

export type TenantBinding = {
	readonly siteId: string;
	readonly orgId: string;
};

type WebRouteTo<Origin extends string> = {
	readonly pattern: string;
	readonly origin: Origin;
};

export type WebRoute =
	| WebRouteTo<"server">
	| WebRouteTo<"assets">
	| WebRouteTo<"api">
	| FileCollectionRoute
	| (WebRouteTo<"media"> & {
			/** HTTPS transform endpoint. Managed routes store its output under the versioned rendition key. */
			readonly fallback?: string;
	  } & (
				| { readonly presets: readonly string[]; readonly renditions?: never }
				| { readonly renditions: Renditions; readonly presets?: never }
			));

export type WebDelivery = {
	readonly routes: readonly WebRoute[];
	readonly tenant?: {
		/** Exact or single-label wildcard delivery aliases. */
		readonly hosts: readonly string[];
		/** An issued us-east-1 ACM certificate covering the aliases, required on AWS. */
		readonly certificateArn?: string;
	};
	readonly media?: {
		/** Existing private S3 bucket on AWS and stage-relative directory locally. */
		readonly bucket: string;
		/** AWS region of an existing media bucket, if different from the deployment region. */
		readonly region?: string;
	};
};

const segment = /^[A-Za-z0-9_-]+$/u;
const hostname =
	/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

export function tenantHost(value: string): string {
	const host = value.toLowerCase().replace(/\.$/u, "");
	if (host.length > 253 || !hostname.test(host))
		throw new Error("Invalid tenant hostname.");
	return host;
}

export function coversHost(hosts: readonly string[], host: string): boolean {
	return hosts.some((alias) =>
		alias.startsWith("*.")
			? host.slice(host.indexOf(".") + 1) === alias.slice(2) &&
				host.includes(".")
			: alias === host,
	);
}

export function validBinding(binding: TenantBinding): boolean {
	return [binding.siteId, binding.orgId].every(
		(value) =>
			typeof value === "string" && value.length <= 128 && segment.test(value),
	);
}

export function validateDelivery(delivery: WebDelivery): void {
	const patterns = new Set<string>();
	for (const route of delivery.routes) {
		if (
			!/^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._*-]*$/u.test(route.pattern) ||
			(route.pattern.includes("*") && !route.pattern.endsWith("/*")) ||
			patterns.has(route.pattern) ||
			patterns.has("/*")
		)
			throw new Error(
				`Invalid, duplicate or unreachable web route "${route.pattern}".`,
			);
		patterns.add(route.pattern);
		if (route.origin === "files") {
			if (
				!route.pattern.endsWith("/*") ||
				route.pattern === "/*" ||
				(route.scope === "tenant" && !delivery.tenant)
			)
				throw new Error(
					"File delivery requires a route prefix and tenant collections require tenant delivery.",
				);
			for (const definition of Object.values(route.renditions))
				validateRenditions(definition);
		}
		if (route.origin === "media") {
			if (
				!delivery.media ||
				!delivery.tenant ||
				!route.pattern.endsWith("/*") ||
				(!route.renditions &&
					(!route.presets?.length ||
						route.presets.some((preset) => !segment.test(preset))))
			)
				throw new Error(
					"Media routes require a media bucket, tenants, a prefix and allowed presets.",
				);
			if (route.renditions) validateRenditions(route.renditions);
			if (route.fallback) {
				const target = new URL(route.fallback);
				if (
					target.protocol !== "https:" ||
					target.username ||
					target.password ||
					target.hash ||
					target.search
				)
					throw new Error("Web transform fallback must be an HTTPS endpoint.");
			}
		}
	}
	if (
		delivery.media &&
		!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u.test(delivery.media.bucket)
	)
		throw new Error("Invalid web media bucket name.");
	if (
		delivery.tenant &&
		(!delivery.tenant.hosts.length ||
			delivery.tenant.hosts.some(
				(alias) =>
					alias.replace(/^\*\./u, "") !==
					tenantHost(alias.replace(/^\*\./u, "")),
			))
	)
		throw new Error("Tenant delivery requires canonical host aliases.");
}

export type WebOrigins = {
	readonly binding: (host: string) => Promise<TenantBinding | undefined>;
	readonly server: (request: Request) => Response | Promise<Response>;
	readonly api: (request: Request) => Response | Promise<Response>;
	readonly asset: (
		key: string,
		method: string,
		request?: Request,
	) => Promise<Response>;
	/** Read public bytes or metadata. Return 403 for a private object and 404 for a miss. */
	readonly media: (
		key: string,
		method: string,
		request?: Request,
	) => Promise<Response>;
	readonly rendition?: (job: RenditionJob) => Promise<string | undefined>;
	readonly location?: (
		origin: "assets" | "media",
		key: string,
		method: string,
	) => Promise<string>;
	readonly files?: (
		route: FileCollectionRoute,
		parts: readonly string[],
		request: Request,
		binding: TenantBinding | undefined,
		mode: "serve" | "probe",
	) => Promise<Response>;
	readonly transform: (request: Request) => Promise<Response>;
};

function withPath(request: Request, url: URL, path: string): Request {
	url.pathname = path;
	return new Request(url.href, request);
}

function match(pattern: string, path: string): boolean {
	return pattern.endsWith("/*")
		? path.startsWith(pattern.slice(0, -1))
		: pattern === path;
}

function safePath(path: string): string[] | undefined {
	try {
		const parts = path.slice(1).split("/").map(decodeURIComponent);
		return parts.every(
			(part) => part !== "." && part !== ".." && !/[\\/\p{Cc}]/u.test(part),
		)
			? parts
			: undefined;
	} catch {
		return undefined;
	}
}

async function storedResponse(
	origins: WebOrigins,
	origin: "assets" | "media",
	key: string,
	request: Request,
	probe: boolean,
) {
	if (probe) {
		if (!origins.location) throw new Error("Missing object delivery origin.");
		return new Response(null, {
			status: 204,
			headers: {
				"x-telos-object": await origins.location(origin, key, request.method),
			},
		});
	}
	return origins[origin === "assets" ? "asset" : "media"](
		key,
		request.method,
		request,
	);
}

async function mediaResponse(
	request: Request,
	route: Extract<WebRoute, { origin: "media" }>,
	delivery: WebDelivery,
	origins: WebOrigins,
	orgId: string,
	parts: string[],
	mode: DeliveryMode,
): Promise<Response> {
	const [preset, requestedOrg, binaryId, filename] = parts;
	if (
		parts.length !== 4 ||
		!preset ||
		!(route.renditions
			? Object.hasOwn(route.renditions.presets, preset)
			: route.presets.includes(preset)) ||
		requestedOrg !== orgId ||
		!binaryId ||
		(route.renditions && binaryId.length > 128) ||
		!segment.test(binaryId) ||
		!filename
	)
		return new Response(null, { status: 404 });
	const extension = /\.([A-Za-z0-9]+)$/u.exec(filename)?.[1];
	if (!extension || !/^[ -~]+$/u.test(filename))
		return new Response(null, { status: 404 });
	const probe = mode === "probe";
	const sourceKey = `media/${orgId}/${binaryId}`;
	// A derived object's own visibility cannot grant access to a private source.
	const original = await origins.media(sourceKey, "HEAD");
	await original.body?.cancel();
	if (!original.ok) return new Response(null, { status: 404 });
	const target = route.fallback ? new URL(route.fallback) : undefined;
	let transform: Request | undefined;
	if (target) {
		target.pathname = `${target.pathname.replace(/\/$/u, "")}/${sourceKey}/${preset === "custom" ? encodeURIComponent(filename) : `${preset}.${extension}`}`;
		if (!route.renditions) target.search = new URL(request.url).search;
		transform = new Request(target.href, {
			method: route.renditions ? "GET" : request.method,
			headers: {
				"x-source-bucket": delivery.media?.bucket ?? "",
				"x-source-key": sourceKey,
				"x-preset": preset,
				"x-filename": route.renditions
					? binaryId
					: filename.slice(0, -(extension.length + 1)),
				"x-require-public": "true",
			},
			redirect: "error",
		});
	}
	if (route.renditions) {
		if (
			mode === "legacy-transform" ||
			extension !== renditionFormat(route.renditions, preset)
		)
			return new Response(null, { status: 404 });
		if (!origins.rendition) throw new Error("Missing rendition worker.");
		const key = await origins.rendition({
			sourceKey,
			definition: route.renditions,
			preset,
			...(transform ? { custom: transform } : {}),
		});
		return key
			? storedResponse(origins, "media", key, request, probe)
			: new Response(null, { status: 404 });
	}
	if (preset !== "custom" && mode !== "legacy-transform") {
		const key = `${sourceKey}/${preset}.${extension}`;
		const rendition = probe
			? await origins.media(key, "HEAD")
			: await storedResponse(origins, "media", key, request, false);
		if (rendition.status === 403) {
			await rendition.body?.cancel();
			return new Response(null, { status: 404 });
		}
		if (rendition.status !== 404)
			return probe && rendition.ok
				? storedResponse(origins, "media", key, request, true)
				: rendition;
		await rendition.body?.cancel();
	}
	if (!transform) return new Response(null, { status: 404 });
	return probe
		? new Response(null, { status: 202 })
		: origins.transform(transform);
}

const reserved = [
	"x-telos-host",
	"x-telos-origin",
	"x-telos-object-probe",
	"x-telos-legacy-transform",
	"x-telos-site-id",
	"x-telos-org-id",
	"x-source-bucket",
	"x-source-key",
	"x-preset",
	"x-filename",
	"x-require-public",
	"forwarded",
	"x-forwarded-host",
];

type DeliveryMode = "serve" | "probe" | "legacy-transform";

export function webDelivery(
	delivery: WebDelivery,
	api: string,
	origins: WebOrigins,
) {
	return async (
		incoming: Request,
		mode: DeliveryMode = "serve",
	): Promise<Response> => {
		const probe = mode === "probe";
		const url = new URL(incoming.url);
		const parts = safePath(url.pathname);
		if (!parts) return new Response(null, { status: 400 });
		const route = delivery.routes.find((entry) =>
			match(entry.pattern, url.pathname),
		);
		if (
			!route ||
			(probe &&
				route.origin !== "assets" &&
				route.origin !== "media" &&
				route.origin !== "files")
		)
			return new Response(null, { status: 404 });
		let binding: TenantBinding | undefined;
		if (delivery.tenant) {
			if (!coversHost(delivery.tenant.hosts, url.hostname))
				return new Response(null, { status: 404 });
			binding = await origins.binding(url.hostname);
			if (!binding || !validBinding(binding))
				return new Response(null, {
					status: 404,
					headers: { "cache-control": "no-store" },
				});
		}
		const request = new Request(incoming, { redirect: "manual" });
		for (const header of reserved) request.headers.delete(header);
		request.headers.set("host", url.host);
		if (binding) {
			request.headers.set("x-telos-site-id", binding.siteId);
			request.headers.set("x-telos-org-id", binding.orgId);
		}
		let response: Response;
		switch (route.origin) {
			case "api":
				if (url.pathname !== api && !url.pathname.startsWith(`${api}/`))
					return new Response(null, { status: 404 });
				response = await origins.api(
					withPath(request, url, url.pathname.slice(api.length) || "/"),
				);
				break;
			case "server":
				response = await origins.server(
					binding
						? withPath(request, url, `/${binding.siteId}${url.pathname}`)
						: request,
				);
				break;
			case "files":
				if (!origins.files || mode === "legacy-transform")
					return new Response(null, { status: 404 });
				response = await origins.files(
					route,
					parts.slice(route.pattern.split("/").length - 2),
					request,
					binding,
					mode,
				);
				break;
			case "assets":
			case "media":
				if (mode === "legacy-transform" && route.origin !== "media")
					return new Response(null, { status: 404 });
				if (request.method !== "GET" && request.method !== "HEAD")
					return new Response(null, {
						status: 405,
						headers: { allow: "GET, HEAD" },
					});
				response =
					route.origin === "assets"
						? await storedResponse(
								origins,
								"assets",
								parts.join("/"),
								request,
								probe,
							)
						: await mediaResponse(
								request,
								route,
								delivery,
								origins,
								binding?.orgId ?? "",
								parts.slice(route.pattern.split("/").length - 2),
								mode,
							);
				break;
		}
		const headers = new Headers(response.headers);
		if (binding || route.origin !== "assets")
			headers.set("cache-control", "private, no-store");
		if (request.method === "HEAD") await response.body?.cancel();
		return new Response(request.method === "HEAD" ? null : response.body, {
			status: response.status,
			headers,
		});
	};
}
