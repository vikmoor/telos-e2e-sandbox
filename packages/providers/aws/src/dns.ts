import * as aws from "@pulumi/aws";
import type { DnsContext, DnsProvider, DnsZone } from "telos/platform";
import { effectiveProfile } from "./clients.ts";

export type Route53Options = {
	readonly region?: string;
	/** AWS_PROFILE for credentials. Omit to use the ambient credential chain. */
	readonly profile?: string;
	readonly assumeRole?: {
		readonly roleArn: string;
		readonly externalId?: string;
	};
};

/**
 * Route 53 as a stage's DNS. The default on AWS stages; name it explicitly
 * only to point at another account or profile. Zones are found by walking
 * up from the domain to the nearest public hosted zone.
 */
export function route53(options: Route53Options = {}): DnsProvider {
	const providers = new Map<string, aws.Provider>();
	const providerFor = (context: DnsContext): aws.Provider => {
		let provider = providers.get(context.prefix);
		if (!provider) {
			const profile = effectiveProfile(options.profile);
			provider = new aws.Provider(`${context.prefix}-route53`, {
				region: options.region ?? "us-east-1",
				...(profile ? { profile } : {}),
				...(options.assumeRole ? { assumeRoles: [options.assumeRole] } : {}),
			});
			providers.set(context.prefix, provider);
		}
		return provider;
	};
	return {
		name: "route53",
		async zone(domain, context): Promise<DnsZone> {
			const provider = providerFor(context);
			const labels = domain.split(".");
			for (let index = 0; index <= labels.length - 2; index++) {
				const name = labels.slice(index).join(".");
				try {
					const zone = await aws.route53.getZone(
						{ name, privateZone: false },
						{ provider },
					);
					return { id: zone.zoneId, name };
				} catch {
					// not this one; try the parent
				}
			}
			throw new Error(
				`No Route 53 hosted zone in this account holds "${domain}". Create one for it or a parent, or hand DNS to another provider with dns: cloudflare().`,
			);
		},
		record(id, record, context) {
			const created = new aws.route53.Record(
				id,
				{
					zoneId: record.zone.id,
					name: record.name,
					type: record.type,
					records: [record.value],
					ttl: record.ttl ?? 60,
					allowOverwrite: true,
				},
				{ provider: providerFor(context) },
			);
			return { fqdn: created.fqdn };
		},
	};
}
