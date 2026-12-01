import { mediaSegment, validateRenditions } from "../media/index.ts";
import { apiPath, idPattern } from "./paths.ts";
import type {
	FileCollection,
	FileCollectionOptions,
	FileRenditions,
	FileScope,
	FileUrlOptions,
} from "./types.ts";

const contentTypes = new Set<string>([
	"image/jpeg",
	"image/png",
	"image/webp",
	"image/gif",
	"application/pdf",
]);

export function fileCollection<
	const Scope extends FileScope,
	const Groups extends FileRenditions = Record<never, never>,
>(
	name: string,
	options: FileCollectionOptions<Scope, Groups>,
): FileCollection<Scope, Groups> {
	if (!/^[A-Z][A-Za-z0-9]{0,63}$/u.test(name))
		throw new Error("Invalid file collection name.");
	if (options.scope !== "tenant" && options.scope !== "application")
		throw new Error("Invalid file collection scope.");
	const accepted = Object.entries(options.accept);
	if (
		!accepted.length ||
		accepted.some(
			([type, limit]) =>
				!contentTypes.has(type) ||
				!Number.isSafeInteger(limit.maxBytes) ||
				limit.maxBytes < 1 ||
				limit.maxBytes > 24 * 1024 * 1024,
		)
	) {
		throw new Error(
			"File collections require supported MIME types with limits from 1 byte through 24 MiB.",
		);
	}
	for (const [group, renditions] of Object.entries(options.renditions ?? {})) {
		if (!mediaSegment.test(group)) throw new Error("Invalid rendition group.");
		validateRenditions(renditions);
	}
	if (
		options.legacy &&
		(!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u.test(options.legacy.bucket) ||
			options.scope !== "tenant")
	)
		throw new Error(
			"Legacy adoption requires a tenant collection and a valid bucket.",
		);
	function publicUrl(id: string, delivery?: FileUrlOptions) {
		if (!idPattern.test(id)) throw new Error("Invalid file ID.");
		if (delivery?.route)
			return collection.delivery(delivery.route).pattern.slice(0, -1) + id;
		if (options.scope === "tenant")
			throw new Error("Tenant files require a configured delivery route.");
		return `${apiPath(delivery?.apiPrefix)}/public/${name}/${id}`;
	}
	const collection: FileCollection<Scope, Groups> = {
		kind: "fileCollection",
		name,
		options,
		publicUrl,
		renditionUrl(id, group, preset, delivery) {
			const groups = options.renditions;
			if (
				!groups ||
				!Object.hasOwn(groups, group) ||
				!Object.hasOwn(groups[group]?.presets ?? {}, preset)
			)
				throw new Error("Unknown file rendition.");
			return `${publicUrl(id, delivery)}/${group}/${preset}`;
		},
		async use(...scope) {
			const { collectionHandle } = await import("./runtime.ts");
			return collectionHandle(collection, scope[0]?.orgId);
		},
		delivery(pattern) {
			if (!/^\/(?:[A-Za-z0-9_-]+\/)+\*$/u.test(pattern))
				throw new Error(
					"File delivery requires a route prefix such as /files/*.",
				);
			return {
				origin: "files",
				pattern,
				collection: name,
				scope: options.scope,
				renditions: options.renditions ?? {},
			};
		},
	};
	return Object.freeze(collection);
}

export type {
	BrowserUpload,
	CollectionHandle,
	DeclaredFileCollection,
	FileCollection,
	FileCollectionOptions,
	FileCollectionRoute,
	FileContentType,
	FileRecord,
	FileRenditions,
	FileScope,
	FileUrlOptions,
	PublicationGrant,
} from "./types.ts";
