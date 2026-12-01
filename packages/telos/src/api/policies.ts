import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	type Cache,
	type CacheStore,
	cacheResourceKey,
} from "../cache/index.ts";
import {
	type CoordinationBinding,
	checkCoordinationId,
	coordinationResourceKey,
	type RateLimit,
} from "../coordination/index.ts";
import {
	ENDPOINT_ADDRESS,
	endpointContract,
	endpointContracts,
	loadEndpoint,
	logger,
	remoteRuntimeOf,
	resolveResource,
} from "../internal/runtime/index.ts";
import { canonicalJson } from "../internal/wire/index.ts";
import { policyDecision, runtimeSpan } from "../trace/index.ts";
import { ApiError } from "./error.ts";
import type { AnyApiEndpoint, ApiContract, ApiOptions } from "./index.ts";

/** Authenticate and authorize this invocation. Return the identity whose policy it shares. */
type PolicyScope = (input: unknown) => string | Promise<string>;

export type QueryCachePolicy = {
	readonly store: Cache;
	readonly ttlSeconds: number;
	readonly scope: "public" | PolicyScope;
};

export type OperationRateLimit = {
	readonly limiter: RateLimit;
	readonly scope?: PolicyScope;
};

async function registeredContract(
	endpoint: AnyApiEndpoint,
	options: ApiOptions,
): Promise<ApiContract> {
	const address = (endpoint as unknown as Record<symbol, unknown>)[
		ENDPOINT_ADDRESS
	];

	if (typeof address === "string") {
		return endpointContract(address);
	}
	// Direct calls to an exported operation can precede its first generated-client call.
	for (const contract of endpointContracts()) {
		if (remoteRuntimeOf(contract.address)) continue;
		if (
			(options.cache && contract.cache?.store === options.cache.store.name) ||
			(options.rateLimit &&
				contract.rateLimit?.limiter === options.rateLimit.limiter.name)
		) {
			if ((await loadEndpoint(contract.address)) === endpoint) return contract;
		}
	}
	throw new Error(
		"An operation with cache or rateLimit must be registered in the application.",
	);
}

// The wire cache only stores losslessly round-trippable JSON. A refinement can
// produce a Date, for example; treating it as an empty object would alias keys.
function losslessJson(value: unknown): string | undefined {
	try {
		const json = JSON.stringify(value);
		return json !== undefined && isDeepStrictEqual(JSON.parse(json), value)
			? json
			: undefined;
	} catch {
		return undefined;
	}
}

export async function applyPolicies(
	endpoint: AnyApiEndpoint,
	options: ApiOptions,
	input: unknown,
	run: () => Promise<unknown>,
): Promise<unknown> {
	const contract = await registeredContract(endpoint, options);
	if (options.rateLimit) {
		const { limiter, scope } = options.rateLimit;
		const tenant = scope
			? checkCoordinationId(await scope(input), "Rate limit scope")
			: "";
		const binding = resolveResource<CoordinationBinding>(
			coordinationResourceKey("rateLimit", limiter.name),
		);
		const result = await runtimeSpan(
			"rateLimit",
			limiter.name,
			async () =>
				binding.rateLimit(tenant, limiter.options).consume(contract.address),
			{ operation: contract.address, method: "consume" },
			(result) => (result.allowed ? "allowed" : "denied"),
			"error",
		).catch((error) => {
			policyDecision("rateLimit", limiter.name, contract.address, "error");
			throw error;
		});
		policyDecision(
			"rateLimit",
			limiter.name,
			contract.address,
			result.allowed ? "allowed" : "denied",
		);
		if (!result.allowed)
			throw new ApiError("rate_limited", "Rate limit exceeded", {
				details: { retryAfterMs: result.retryAfterMs },
			});
	}
	const policy = options.cache;
	if (!policy) return run();
	const scope =
		policy.scope === "public"
			? null
			: checkCoordinationId(await policy.scope(input), "Cache scope");
	if (input !== undefined && losslessJson(input) === undefined) return run();
	const digest = createHash("sha256")
		.update(
			canonicalJson([
				contract.address,
				contract.fingerprint,
				scope,
				input === undefined ? [] : [input],
			]),
		)
		.digest("hex");
	const key = `telos:query:${digest}`;
	const store = resolveResource<CacheStore>(
		cacheResourceKey(policy.store.name),
	);
	try {
		const entry = await runtimeSpan(
			"cache",
			policy.store.name,
			async () => {
				const cached = await store.get(key);
				if (cached === undefined) return undefined;
				const value: unknown = JSON.parse(cached);
				if (!Array.isArray(value) || value.length > 1)
					throw new Error("Invalid cache entry.");
				return value;
			},
			{ operation: contract.address, method: "get" },
			(entry) => (entry ? "hit" : "miss"),
			"error",
		);
		policyDecision(
			"cache",
			policy.store.name,
			contract.address,
			entry ? "hit" : "miss",
		);
		if (entry) return entry[0];
	} catch {
		policyDecision("cache", policy.store.name, contract.address, "error");
		logger.warn(
			{ address: contract.address, cache: policy.store.name },
			"Cache read failed",
		);
	}
	const result = await run();
	const encoded = result === undefined ? "[]" : losslessJson([result]);
	if (encoded !== undefined) {
		try {
			await runtimeSpan(
				"cache",
				policy.store.name,
				() => store.set(key, encoded, { ttlSeconds: policy.ttlSeconds }),
				{ operation: contract.address, method: "set" },
				undefined,
				"error",
			);
		} catch {
			logger.warn(
				{ address: contract.address, cache: policy.store.name },
				"Cache fill failed",
			);
		}
	}
	return result;
}
