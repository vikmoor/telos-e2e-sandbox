import type { EnvironmentSpec } from "telos/platform";

export type DomainSettings = {
	url: string;
	dns: "environment" | "route53" | "cloudflare";
	connection: string;
	zoneId: string;
};

/** Change only domain settings; retain where things run and preview policy. */
export function withDomains(
	spec: EnvironmentSpec,
	settings: DomainSettings,
): EnvironmentSpec {
	const { dns: _dns, ...rest } = spec;
	const next = { ...rest };
	if (spec.previews) {
		const { url: _url, ...previews } = spec.previews;
		next.previews = {
			...previews,
			...(settings.url.trim() ? { url: settings.url.trim() } : {}),
		};
	}
	if (settings.dns === "environment") return next;
	const {
		connection: _connection,
		zoneId: _zoneId,
		...options
	} = spec.dns?.[settings.dns] ?? {};
	return {
		...next,
		dns: {
			[settings.dns]: {
				...options,
				...(settings.connection ? { connection: settings.connection } : {}),
				...(settings.dns === "cloudflare" && settings.zoneId.trim()
					? { zoneId: settings.zoneId.trim() }
					: {}),
			},
		},
	};
}
