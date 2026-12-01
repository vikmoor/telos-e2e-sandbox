import { assertWritable } from "../internal/runtime/effects.ts";
import { resolveResource } from "../internal/runtime/index.ts";

export type RateLimitOptions = {
	readonly limit: number;
	readonly windowMs: number;
};

export type RateLimitResult = {
	readonly allowed: boolean;
	readonly remaining: number;
	/** Zero for an allowed request. Otherwise, milliseconds until the window resets. */
	readonly retryAfterMs: number;
};

export type LockOptions = { readonly leaseMs: number };

export type LockLease = {
	readonly ownerToken: string;
	/** Increases for each acquisition of the same app, declaration, tenant, and key.
	 * Persist the highest token with protected data and reject smaller tokens atomically. */
	readonly fencingToken: bigint;
};

export interface RateLimitHandle {
	consume(key: string): Promise<RateLimitResult>;
	/** Delete expired windows in this handle's scope. */
	cleanup(): Promise<void>;
}

/** Bound operations only affect this acquisition. False means ownership was lost. */
export type BoundLockLease = LockLease & {
	renew(): Promise<boolean>;
	release(): Promise<boolean>;
};

export type TryWithLeaseResult<T> =
	| { readonly acquired: false }
	| { readonly acquired: true; readonly value: T };

export interface RawLockHandle {
	/** Returns undefined when another owner holds the lease or acquisition is contended. */
	tryAcquire(key: string): Promise<LockLease | undefined>;
	/** Release a live lease owned by this token. */
	release(key: string, ownerToken: string): Promise<boolean>;
	/** Extend a live lease from the database's current time with the existing fence. */
	renew(key: string, ownerToken: string): Promise<boolean>;
	/** Clear expired owners in this scope and retain each key's fencing counter. */
	cleanup(): Promise<void>;
}

export interface LockHandle extends RawLockHandle {
	tryAcquire(key: string): Promise<BoundLockLease | undefined>;
	/** Acquire once and release on callback completion. Acquisition does not renew automatically. */
	tryWithLease<T>(
		key: string,
		work: (lease: BoundLockLease) => T | Promise<T>,
	): Promise<TryWithLeaseResult<T>>;
}

type Scoped<Handle> = {
	forApp(): Handle;
	/** Bind a tenant ID obtained from trusted server-side authentication or job context. */
	forTenant(trustedTenantId: string): Handle;
};

export type RateLimit<Name extends string = string> = RateLimitHandle &
	Scoped<RateLimitHandle> & {
		readonly kind: "rateLimit";
		readonly options: RateLimitOptions;
		readonly name: Name;
	};
export type Lock<Name extends string = string> = LockHandle &
	Scoped<LockHandle> & { readonly kind: "lock"; readonly name: Name };

export const coordinationResourceKey = (
	kind: "rateLimit" | "lock",
	name: string,
) => `${kind}:${name}`;

export interface CoordinationBinding {
	rateLimit(tenant: string, options: RateLimitOptions): RateLimitHandle;
	lock(tenant: string, options: LockOptions): RawLockHandle;
}

function checkName(name: string): void {
	if (!/^[A-Z][A-Za-z0-9]*$/u.test(name))
		throw new Error(`Coordination resource "${name}" must be PascalCase.`);
}

function positiveInteger(value: number, label: string): number {
	if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647)
		throw new Error(`${label} must be an integer between 1 and 2147483647.`);
	return value;
}

export function checkCoordinationId(value: string, label: string): string {
	if (
		typeof value !== "string" ||
		!value ||
		value.includes("\0") ||
		Buffer.from(value).toString() !== value ||
		Buffer.byteLength(value) > 512
	)
		throw new Error(
			`${label} must be a nonempty Unicode string of at most 512 bytes without null characters.`,
		);
	return value;
}

/** Declare a fixed-window limit. The first accepted request starts each window. */
export function rateLimit<const Name extends string>(
	name: Name,
	options: RateLimitOptions,
): RateLimit<Name> {
	checkName(name);
	const config = {
		limit: positiveInteger(options.limit, "limit"),
		windowMs: positiveInteger(options.windowMs, "windowMs"),
	};
	const binding = coordinationResourceKey("rateLimit", name);
	const scoped = (tenant: string): RateLimitHandle => {
		const store = () =>
			resolveResource<CoordinationBinding>(binding).rateLimit(tenant, config);
		return {
			async consume(key) {
				assertWritable("call rateLimit.consume()");
				return store().consume(key);
			},
			async cleanup() {
				assertWritable("call rateLimit.cleanup()");
				return store().cleanup();
			},
		};
	};
	return {
		kind: "rateLimit",
		options: Object.freeze(config),
		name,
		...scoped(""),
		forApp: () => scoped(""),
		forTenant: (id) => scoped(checkCoordinationId(id, "Trusted tenant ID")),
	};
}

/** Declare a nonblocking lease lock with a fencing token per key. */
export function lock<const Name extends string>(
	name: Name,
	options: LockOptions,
): Lock<Name> {
	checkName(name);
	const config = { leaseMs: positiveInteger(options.leaseMs, "leaseMs") };
	const binding = coordinationResourceKey("lock", name);
	const scoped = (tenant: string): LockHandle => {
		const store = () =>
			resolveResource<CoordinationBinding>(binding).lock(tenant, config);
		const handle: LockHandle = {
			async tryAcquire(key) {
				assertWritable("call lock.tryAcquire()");
				const binding = store();
				const lease = await binding.tryAcquire(key);
				if (!lease) return undefined;
				return {
					...lease,
					renew() {
						assertWritable("call lock.renew()");
						return binding.renew(key, lease.ownerToken);
					},
					release() {
						assertWritable("call lock.release()");
						return binding.release(key, lease.ownerToken);
					},
				};
			},
			async tryWithLease(key, work) {
				const lease = await handle.tryAcquire(key);
				if (!lease) return { acquired: false };
				let value: Awaited<ReturnType<typeof work>>;
				try {
					value = await work(lease);
				} catch (error) {
					try {
						await lease.release();
					} catch {
						// Preserve the callback error. The lease will expire.
					}
					throw error;
				}
				await lease.release();
				return { acquired: true, value };
			},
			async release(key, ownerToken) {
				assertWritable("call lock.release()");
				return store().release(key, ownerToken);
			},
			async renew(key, ownerToken) {
				assertWritable("call lock.renew()");
				return store().renew(key, ownerToken);
			},
			async cleanup() {
				assertWritable("call lock.cleanup()");
				return store().cleanup();
			},
		};
		return handle;
	};
	return {
		kind: "lock",
		name,
		...scoped(""),
		forApp: () => scoped(""),
		forTenant: (id) => scoped(checkCoordinationId(id, "Trusted tenant ID")),
	};
}
