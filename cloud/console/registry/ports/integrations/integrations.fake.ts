import type { ProviderCopy } from "~registry/domain/providers.ts";
import type {
	CloudflareZone,
	Integrations,
	Verified,
} from "./integrations.port.ts";

/** Scripted answers: credentials are accepted when they start with "good". */
export class FakeIntegrations implements Integrations {
	zones: CloudflareZone[] = [
		{ id: "zone-1", name: "example.com", status: "active" },
		{ id: "zone-2", name: "example.org", status: "pending" },
	];

	async verify(
		kind: ProviderCopy["verify"],
		credential: string,
	): Promise<Verified> {
		if (kind === "none") return { ok: true, detail: "stored without a check" };
		return credential.startsWith("good")
			? { ok: true, detail: `accepted by ${kind}` }
			: { ok: false, detail: "authorization failed" };
	}

	async cloudflareZones(token: string): Promise<readonly CloudflareZone[]> {
		if (!token.startsWith("good")) throw new Error("Invalid API Token");
		return this.zones;
	}
}
