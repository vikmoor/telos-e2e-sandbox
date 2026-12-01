import type { CacheStore } from "../../cache/index.ts";
import { type CacheBinding, validateTtl } from "./types.ts";

type CacheEntry = { value: string; expiresAt: number };
const CACHE_ENTRIES = 10_000;

// Separately bundled runtimes in the local host share a process and stage.
const stateKey = Symbol.for("telos.local.caches");
const processState = globalThis as typeof globalThis & {
	[stateKey]?: Map<string, Map<string, CacheEntry>>;
};

export function localCache(now: () => number, directory?: string) {
	processState[stateKey] ??= new Map();
	const stores = processState[stateKey];
	const entries =
		(directory === undefined ? undefined : stores.get(directory)) ??
		new Map<string, CacheEntry>();
	if (directory !== undefined) stores.set(directory, entries);
	return {
		clear: () => entries.clear(),
		async get(key) {
			const entry = entries.get(key);
			if (!entry) return undefined;
			if (entry.expiresAt > now()) return entry.value;
			entries.delete(key);
			return undefined;
		},
		async set(key, value, { ttlSeconds }) {
			validateTtl(ttlSeconds);
			const expiresAt = now() + ttlSeconds * 1000;
			entries.delete(key);
			entries.set(key, { value, expiresAt });
			if (entries.size > CACHE_ENTRIES) {
				const oldest = entries.keys().next();
				if (!oldest.done) entries.delete(oldest.value);
			}
		},
		async delete(key) {
			entries.delete(key);
		},
	} satisfies CacheStore & { clear(): void };
}

export function upstashCache(
	{ url, token }: Extract<CacheBinding, { kind: "upstash" }>,
	request = fetch,
): CacheStore {
	async function command(...args: (string | number)[]): Promise<unknown> {
		let response: Response;
		try {
			response = await request(url, {
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
					"Upstash-Encoding": "base64",
				},
				body: JSON.stringify(args),
				redirect: "error",
			});
		} catch {
			throw new Error("Upstash cache request failed.");
		}
		if (!response.ok)
			throw new Error(
				`Upstash cache request failed (HTTP ${response.status}).`,
			);
		const payload = (await response.json()) as {
			result?: unknown;
			error?: unknown;
		};
		if (
			!payload ||
			typeof payload !== "object" ||
			payload.error ||
			!("result" in payload)
		)
			throw new Error("Upstash cache command failed.");
		return payload.result;
	}

	return {
		async get(key) {
			const result = await command("GET", key);
			if (result === null) return undefined;
			if (typeof result !== "string")
				throw new Error("Upstash returned an invalid cache value.");
			return Buffer.from(result, "base64").toString("utf8");
		},
		async set(key, value, { ttlSeconds }) {
			validateTtl(ttlSeconds);
			await command("SET", key, value, "EX", ttlSeconds);
		},
		async delete(key) {
			await command("DEL", key);
		},
	};
}
