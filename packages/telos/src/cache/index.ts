import { assertWritable } from "../internal/runtime/effects.ts";
import { createLazyHandle } from "../internal/runtime/handle.ts";

export type CacheSetOptions = { readonly ttlSeconds: number };

export interface CacheStore {
	/** A missing, expired, or evicted entry returns undefined. */
	get(key: string): Promise<string | undefined>;
	/** Store a string with a positive whole number of seconds to live. */
	set(key: string, value: string, options: CacheSetOptions): Promise<void>;
	delete(key: string): Promise<void>;
}

export type Cache<Name extends string = string> = CacheStore & {
	readonly kind: "cache";
	readonly name: Name;
};

export function cacheResourceKey(name: string): string {
	return `cache:${name}`;
}

/** Declare a string cache and register it in the owning module's caches. */
export function cache<const Name extends string>(name: Name): Cache<Name> {
	if (!/^[A-Z][A-Za-z0-9]*$/u.test(name))
		throw new Error(
			`Cache name "${name}" must be PascalCase (e.g. "ProductCache").`,
		);
	return createLazyHandle<CacheStore, Pick<Cache<Name>, "kind" | "name">>(
		cacheResourceKey(name),
		{ kind: "cache", name },
		undefined,
		(method) => {
			if (method === "set" || method === "delete")
				assertWritable(`call cache.${method}()`);
		},
	);
}
