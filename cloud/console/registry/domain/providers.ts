import {
	PROVIDERS,
	type ProviderId,
	providerCapabilities,
} from "telos/platform";

/**
 * What the console says about each provider beyond what the platform
 * knows: what connecting it enables, where the credential comes from, and
 * which check runs before a key is stored.
 */
export type ProviderCopy = {
	readonly id: ProviderId;
	readonly label: string;
	readonly purpose: string;
	readonly obtain: string;
	readonly docs?: string;
	/** Which check the integrations port runs before storing an API key; "none" stores as is. */
	readonly verify: "neon" | "cloudflare" | "resend" | "none";
};

const COPY: Readonly<Record<ProviderId, Omit<ProviderCopy, "id" | "label">>> = {
	aws: {
		purpose: "Compute, databases, web apps, and DNS in your own AWS account.",
		obtain:
			"A one-click CloudFormation stack creates a role this workspace may assume.",
		verify: "none",
	},
	neon: {
		purpose: "Postgres: a project per environment and a branch per preview.",
		obtain:
			"An API key from the Neon console under Account settings, API keys.",
		docs: "https://console.neon.tech/app/settings/api-keys",
		verify: "neon",
	},
	cloudflare: {
		purpose: "DNS records for stable preview URLs.",
		obtain:
			"An API token with Zone:Read and DNS:Edit on the zone, from the Cloudflare dashboard under My profile, API tokens.",
		docs: "https://dash.cloudflare.com/profile/api-tokens",
		verify: "cloudflare",
	},
	resend: {
		purpose: "Transactional email from application code.",
		obtain: "An API key from the Resend dashboard under API keys.",
		docs: "https://resend.com/api-keys",
		verify: "resend",
	},
	github: {
		purpose: "Deploys from repositories and previews for pull requests.",
		obtain: "A private GitHub App the console registers for you.",
		verify: "none",
	},
};

export function providerCopy(id: ProviderId): ProviderCopy {
	return { id, label: PROVIDERS[id].label, ...COPY[id] };
}

/** Every provider as the picker shows it. */
export const PROVIDER_CATALOG: readonly (ProviderCopy & {
	readonly capabilities: readonly string[];
	readonly authentication: string;
})[] = (Object.keys(PROVIDERS) as ProviderId[]).map((id) => ({
	...providerCopy(id),
	capabilities: [...providerCapabilities(id)],
	authentication: PROVIDERS[id].authentication,
}));
