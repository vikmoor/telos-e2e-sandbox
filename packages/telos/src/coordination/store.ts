import { randomUUID } from "node:crypto";
import type { MigrationClient } from "../internal/host/migrate.ts";
import { bindResource } from "../internal/runtime/index.ts";
import {
	type CoordinationBinding,
	checkCoordinationId,
	coordinationResourceKey,
	type RateLimitResult,
} from "./index.ts";

type Declaration = { readonly name: string; readonly module?: string };
export type CoordinationDeclarations = {
	readonly rateLimits?: readonly Declaration[];
	readonly locks?: readonly Declaration[];
};

export function hasCoordination(manifest: CoordinationDeclarations): boolean {
	return Boolean(manifest.rateLimits?.length || manifest.locks?.length);
}

export function bindCoordination(
	db: MigrationClient,
	app: string,
	manifest: CoordinationDeclarations,
): void {
	for (const [kind, declarations] of [
		["rateLimit", manifest.rateLimits],
		["lock", manifest.locks],
	] as const) {
		for (const declaration of declarations ?? []) {
			const namespace = JSON.stringify([
				app,
				declaration.module,
				declaration.name,
			]);
			bindResource(
				coordinationResourceKey(kind, declaration.name),
				coordinationStore(db, namespace),
			);
		}
	}
}

const byKey = "namespace = $1 and tenant = $2 and key = $3";

export function coordinationStore(
	db: MigrationClient,
	namespace: string,
): CoordinationBinding {
	const keyParams = (tenant: string, key: string) =>
		[namespace, tenant, checkCoordinationId(key, "Coordination key")] as const;

	return {
		rateLimit: (tenant, { limit, windowMs }) => ({
			async consume(key) {
				const params = keyParams(tenant, key);
				return db.transaction(async (tx) => {
					// The upsert holds the row lock even when cleanup has just removed the old row.
					await tx.query(
						`insert into telos_rate_limits (namespace, tenant, key)
						values ($1, $2, $3) on conflict (namespace, tenant, key)
						do update set used = telos_rate_limits.used`,
						params,
					);
					const { rows } = await tx.query<RateLimitResult>(
						`
						with stamp as materialized (select clock_timestamp() as now),
						decision as (
							select expires_at <= now as expired, used < $4 as available, now
							from telos_rate_limits cross join stamp where ${byKey}
						)
						update telos_rate_limits set
							used = case when expired then 1 when available then used + 1 else used end,
							expires_at = case when expired then now + $5::integer * interval '1 millisecond' else expires_at end
						from decision where ${byKey}
						returning expired or available as allowed, greatest(0, $4 - used) as remaining,
							case when expired or available then 0 else
								ceil(extract(epoch from expires_at - now) * 1000)::double precision end as "retryAfterMs"
					`,
						[...params, limit, windowMs],
					);
					const result = rows[0];
					if (!result)
						throw new Error("Rate limit row disappeared during consume.");
					return result;
				});
			},
			async cleanup() {
				await db.query(
					`delete from telos_rate_limits where namespace = $1 and tenant = $2
					and expires_at <= statement_timestamp()`,
					[namespace, tenant],
				);
			},
		}),
		lock: (tenant, { leaseMs }) => {
			const updateOwner = async (
				key: string,
				token: string,
				renew: boolean,
			) => {
				const params = keyParams(tenant, key);
				return db.transaction(async (tx) => {
					const held = await tx.query(
						`select 1 from telos_locks where ${byKey}
						and owner::text = $4 for update`,
						[...params, token],
					);
					if (!held.rows.length) return false;
					const { rows } = await tx.query(
						`
						with stamp as materialized (select clock_timestamp() as now)
						update telos_locks set
							owner = case when $5::boolean then owner else null end,
							expires_at = case when $5 then now + $6::integer * interval '1 millisecond' else '-infinity' end
						from stamp where ${byKey} and owner::text = $4 and expires_at > now
						returning 1
					`,
						[...params, token, renew, leaseMs],
					);
					return rows.length > 0;
				});
			};
			return {
				async tryAcquire(key) {
					const params = keyParams(tenant, key);
					const ownerToken = randomUUID();
					return db.transaction(async (tx) => {
						await tx.query(
							`insert into telos_locks (namespace, tenant, key)
							values ($1, $2, $3) on conflict (namespace, tenant, key) do nothing`,
							params,
						);
						const held = await tx.query(
							`select 1 from telos_locks where ${byKey}
							for update skip locked`,
							params,
						);
						if (!held.rows.length) return undefined;
						const { rows } = await tx.query<{ fence: string }>(
							`
							with stamp as materialized (select clock_timestamp() as now)
							update telos_locks set owner = $4, fence = fence + 1,
								expires_at = now + $5::integer * interval '1 millisecond'
							from stamp where ${byKey} and expires_at <= now
							returning fence::text
						`,
							[...params, ownerToken, leaseMs],
						);
						return (
							rows[0] && { ownerToken, fencingToken: BigInt(rows[0].fence) }
						);
					});
				},
				release: (key, ownerToken) => updateOwner(key, ownerToken, false),
				renew: (key, ownerToken) => updateOwner(key, ownerToken, true),
				async cleanup() {
					await db.query(
						`update telos_locks set owner = null, expires_at = '-infinity'
						where namespace = $1 and tenant = $2 and owner is not null
						  and expires_at <= statement_timestamp()`,
						[namespace, tenant],
					);
				},
			};
		},
	};
}
