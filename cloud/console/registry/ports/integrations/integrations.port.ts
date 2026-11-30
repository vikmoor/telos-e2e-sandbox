import { port } from "telos/port";
import type { ProviderCopy } from "~registry/domain/providers.ts";

export type CloudflareZone = {
	readonly id: string;
	readonly name: string;
	readonly status: string;
};

export type Verified =
	| { readonly ok: true; readonly detail: string }
	| { readonly ok: false; readonly detail: string };

/** The third-party APIs the console talks to on a person's behalf, to check a credential before storing it. */
export interface Integrations {
	/** Whether a credential is accepted by its service. Kinds with no check pass. */
	verify(kind: ProviderCopy["verify"], credential: string): Promise<Verified>;
	/** The zones a Cloudflare token can see. Throws when the token is rejected. */
	cloudflareZones(token: string): Promise<readonly CloudflareZone[]>;
}

export const integrations = port<Integrations>("Integrations", {
	default: async () =>
		new (await import("./integrations.http.ts")).HttpIntegrations(),
	test: async () =>
		new (await import("./integrations.fake.ts")).FakeIntegrations(),
});
