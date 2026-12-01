import { createHash } from "node:crypto";
import { resolveTxt } from "node:dns/promises";
import {
	coversHost,
	type TenantBinding,
	tenantHost,
	validBinding,
} from "./delivery.ts";

export type TenantRegistry = {
	readonly put: (host: string, binding: TenantBinding) => Promise<void>;
	readonly remove: (host: string, binding: TenantBinding) => Promise<void>;
};

export type TenantDeployment = {
	readonly hosts: readonly string[];
	readonly registry: TenantRegistry;
};

export function tenantChallenge(hostname: string, binding: TenantBinding) {
	const host = tenantHost(hostname);
	if (!validBinding(binding)) throw new Error("Invalid tenant identifiers.");
	const token = createHash("sha256")
		.update(JSON.stringify([host, binding.siteId, binding.orgId]))
		.digest("hex");
	return { name: `_telos.${host}`, value: `telos-verification=${token}` };
}

/** The caller supplies an authorized deployment registry. */
export function manageTenants(
	deployment: TenantDeployment,
	lookup: typeof resolveTxt = resolveTxt,
) {
	function checked(hostname: string, binding: TenantBinding): string {
		const host = tenantHost(hostname);
		if (!validBinding(binding) || !coversHost(deployment.hosts, host))
			throw new Error("Invalid tenant binding for this deployment.");
		return host;
	}
	return {
		async bind(hostname: string, binding: TenantBinding) {
			const host = checked(hostname, binding);
			const challenge = tenantChallenge(host, binding);
			const records = await lookup(challenge.name);
			if (!records.some((record) => record.join("") === challenge.value))
				throw new Error(`Tenant verification failed for ${host}.`);
			await deployment.registry.put(host, binding);
		},
		async unbind(hostname: string, binding: TenantBinding) {
			await deployment.registry.remove(checked(hostname, binding), binding);
		},
	};
}
