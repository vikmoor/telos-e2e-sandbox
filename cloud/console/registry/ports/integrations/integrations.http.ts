import { neonClient } from "@telos/provider-neon";
import type { ProviderCopy } from "~registry/domain/providers.ts";
import type {
	CloudflareZone,
	Integrations,
	Verified,
} from "./integrations.port.ts";

const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";

export class HttpIntegrations implements Integrations {
	async verify(
		kind: ProviderCopy["verify"],
		credential: string,
	): Promise<Verified> {
		try {
			switch (kind) {
				case "neon":
					await neonClient({ apiKey: credential }).ping();
					return { ok: true, detail: "accepted by Neon" };
				case "cloudflare": {
					const zones = await this.cloudflareZones(credential);
					return {
						ok: true,
						detail: `accepted by Cloudflare; sees ${zones.length} zone${zones.length === 1 ? "" : "s"}`,
					};
				}
				case "resend": {
					const response = await fetch("https://api.resend.com/domains", {
						headers: { authorization: `Bearer ${credential}` },
					});
					if (!response.ok)
						throw new Error(`Resend answered ${response.status}`);
					return { ok: true, detail: "accepted by Resend" };
				}
				default:
					return { ok: true, detail: "stored without a check" };
			}
		} catch (error) {
			return { ok: false, detail: (error as Error).message };
		}
	}

	async cloudflareZones(token: string): Promise<readonly CloudflareZone[]> {
		const zones: CloudflareZone[] = [];
		for (let page = 1; ; page++) {
			const response = await fetch(
				`${CLOUDFLARE_API}/zones?per_page=50&page=${page}`,
				{
					headers: { authorization: `Bearer ${token}` },
				},
			);
			const body = (await response.json()) as {
				success?: boolean;
				errors?: { message: string }[];
				result?: { id: string; name: string; status: string }[];
				result_info?: { total_pages?: number };
			};
			if (!response.ok || !body.success) {
				throw new Error(
					body.errors?.map((e) => e.message).join("; ") ||
						`Cloudflare answered ${response.status}`,
				);
			}
			for (const zone of body.result ?? [])
				zones.push({ id: zone.id, name: zone.name, status: zone.status });
			if (page >= (body.result_info?.total_pages ?? 1)) break;
		}
		return zones.sort((a, b) => a.name.localeCompare(b.name));
	}
}
