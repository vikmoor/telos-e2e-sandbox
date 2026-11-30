import * as cf from "@pulumi/cloudflare";
import * as pulumi from "@pulumi/pulumi";
import type { DnsContext, DnsProvider, DnsZone } from "telos/platform";

export type CloudflareOptions = {
	/** The stage secret holding the API token. Default "CloudflareApiToken". The token needs DNS:Edit on the zone, plus Zone:Read unless `zoneId` is given. */
	readonly tokenSecret?: string;
	/** The zone every domain lives in, when known. Skips the lookup, so the token needs only DNS:Edit. */
	readonly zoneId?: string;
};

/** Cloudflare's "auto" TTL; records the ingress creates prefer a short explicit one. */
const DEFAULT_TTL = 60;

/** Cloudflare wants bare names, without the trailing dot AWS puts on validation records. */
function bare(value: string): string {
	return value.endsWith(".") ? value.slice(0, -1) : value;
}

/**
 * Cloudflare as a stage's DNS: `{ provider: aws(...), dns: cloudflare() }`.
 * Records are created DNS-only (not proxied), so the certificate and cache
 * stay with whatever sits behind them. Needs `telos secret set
 * CloudflareApiToken --stage <stage>`.
 */
export function cloudflare(options: CloudflareOptions = {}): DnsProvider {
	const tokenSecret = options.tokenSecret ?? "CloudflareApiToken";
	const providers = new Map<string, cf.Provider>();
	const providerFor = (context: DnsContext): cf.Provider => {
		let provider = providers.get(context.prefix);
		if (!provider) {
			provider = new cf.Provider(`${context.prefix}-cloudflare`, {
				apiToken: pulumi.secret(context.readSecret(tokenSecret)),
			});
			providers.set(context.prefix, provider);
		}
		return provider;
	};
	return {
		name: "cloudflare",
		requiredSecrets: [tokenSecret],
		async zone(domain, context): Promise<DnsZone> {
			if (options.zoneId) return { id: options.zoneId, name: domain };
			const provider = providerFor(context);
			const labels = domain.split(".");
			for (let index = 0; index <= labels.length - 2; index++) {
				const name = labels.slice(index).join(".");
				const found = await cf.getZones({ name }, { provider });
				const [zone] = found.results;
				if (zone) return { id: zone.id, name };
			}
			throw new Error(
				`No Cloudflare zone reachable with ${tokenSecret} holds "${domain}". Add the zone, or give the token Zone:Read on it.`,
			);
		},
		record(id, record, context) {
			const created = new cf.DnsRecord(
				id,
				{
					zoneId: record.zone.id,
					name: pulumi.output(record.name).apply(bare),
					type: record.type,
					content: pulumi.output(record.value).apply(bare),
					ttl: record.ttl ?? DEFAULT_TTL,
					proxied: false,
				},
				{ provider: providerFor(context) },
			);
			return { fqdn: created.name };
		},
	};
}
