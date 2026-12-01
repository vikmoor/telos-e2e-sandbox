/**
 * The providers Telos knows, as data: the vendors a workspace connects to,
 * and the provider packages a document names. The one statement of what
 * each package can be (an environment's provider, a service's or a
 * database's, or DNS) and of what each vendor offers; validation, the
 * console's pickers, and its provider catalog all derive from it. Kept
 * free of everything else in the platform so the browser can use it.
 */

/** A vendor a workspace connects to, and how it authenticates. Provider identity is independent of what its Telos packages can place. */
export const PROVIDERS = {
	aws: {
		label: "AWS",
		authentication: "assume-role",
	},
	neon: {
		label: "Neon",
		authentication: "api-key",
		/** The provider option that names the secret holding the key. */
		option: "apiKeySecret",
		/** The stage secret the key lived in before connections had records. */
		legacySecret: "NeonApiKey",
	},
	upstash: {
		label: "Upstash",
		authentication: "api-key",
		option: "apiKeySecret",
		legacySecret: "UpstashApiKey",
	},
	cloudflare: {
		label: "Cloudflare",
		authentication: "api-key",
		option: "tokenSecret",
		legacySecret: "CloudflareApiToken",
	},
	resend: {
		label: "Resend",
		authentication: "api-key",
		legacySecret: "ResendApiKey",
		/** What it offers beyond what a Telos package places. */
		offers: ["email"],
	},
	github: {
		label: "GitHub",
		authentication: "github-app",
		offers: ["source"],
	},
} as const;

export type ProviderId = keyof typeof PROVIDERS;
export type Authentication = (typeof PROVIDERS)[ProviderId]["authentication"];

export function isProviderId(value: string): value is ProviderId {
	return Object.hasOwn(PROVIDERS, value);
}

/** The providers whose connections hold an API key. */
export type ApiKeyProvider = {
	[P in ProviderId]: (typeof PROVIDERS)[P]["authentication"] extends "api-key"
		? P
		: never;
}[ProviderId];

export function isApiKeyProvider(value: string): value is ApiKeyProvider {
	return isProviderId(value) && PROVIDERS[value].authentication === "api-key";
}

/**
 * The provider packages a document may name, by package suffix. `kinds`
 * is what the package realizes (its `Provider.supports`); `slots` the
 * environment-level slots it may fill; `vendor` the connection it takes.
 * A package that realizes the whole stage by itself (`wholeStage`) is only
 * ever an environment's provider, never one service's or database's.
 */
type PackageDefinition = {
	readonly vendor?: ProviderId;
	readonly kinds: readonly (
		| "database"
		| "bucket"
		| "cache"
		| "runtime"
		| "webApp"
	)[];
	readonly slots: readonly ("provider" | "dns")[];
	readonly wholeStage?: true;
	/**
	 * The kinds whose instances it can make as a copy of another instance
	 * (`RealizeContext.fork`, its `Provider.forks`). A package that realizes
	 * a kind but cannot fork it starts such an instance empty, and the
	 * instance records no `forkOf`.
	 */
	readonly forks?: readonly "database"[];
};

export const PROVIDER_PACKAGES = {
	aws: {
		vendor: "aws",
		kinds: ["runtime", "database", "bucket", "webApp"],
		slots: ["provider"],
	},
	local: {
		kinds: ["database", "bucket", "cache", "runtime", "webApp"],
		slots: ["provider"],
		wholeStage: true,
	},
	neon: { vendor: "neon", kinds: ["database"], slots: [], forks: ["database"] },
	upstash: { vendor: "upstash", kinds: ["cache"], slots: [] },
	external: { kinds: ["database"], slots: [] },
	cloudflare: { vendor: "cloudflare", kinds: [], slots: ["dns"] },
	route53: { vendor: "aws", kinds: [], slots: ["dns"] },
} as const satisfies Readonly<Record<string, PackageDefinition>>;

export type ProviderPackage = keyof typeof PROVIDER_PACKAGES;
type PackageKind = (typeof PROVIDER_PACKAGES)[ProviderPackage]["kinds"][number];
type PackageSlot = (typeof PROVIDER_PACKAGES)[ProviderPackage]["slots"][number];

/** The packages a document may place one component of `kind` on by name: they realize it and do not need the whole stage. */
export type PlaceableOn<K extends PackageKind> = {
	[P in ProviderPackage]: (typeof PROVIDER_PACKAGES)[P] extends {
		readonly wholeStage: true;
	}
		? never
		: K extends (typeof PROVIDER_PACKAGES)[P]["kinds"][number]
			? P
			: never;
}[ProviderPackage];

/** The table read by field, whatever each entry leaves out. */
const PACKAGES: Readonly<Record<ProviderPackage, PackageDefinition>> =
	PROVIDER_PACKAGES;

function isPackage(name: string): name is ProviderPackage {
	return Object.hasOwn(PROVIDER_PACKAGES, name);
}

/** Whether the package `name` makes an instance of `kind` as a copy of another (see `forks`): Neon's databases, and nothing else today. */
export function packageForks(name: string, kind: string): boolean {
	return (
		isPackage(name) &&
		(PACKAGES[name].forks as readonly string[] | undefined)?.includes(kind) ===
			true
	);
}

/** What a document may use a package as: its slots, and the kinds it may run by name. Undefined for a package Telos does not know. */
export function packageUses(
	name: string,
): readonly (PackageSlot | PackageKind)[] | undefined {
	if (!isPackage(name)) return undefined;
	const definition = PACKAGES[name];
	return [
		...definition.slots,
		...(definition.wholeStage ? [] : definition.kinds),
	];
}

/** The packages one component of `kind` can be placed on by name, in table order. */
export function placeableOn<K extends PackageKind>(
	kind: K,
): readonly PlaceableOn<K>[] {
	return (Object.keys(PROVIDER_PACKAGES) as ProviderPackage[]).filter(
		(name) => packageUses(name)?.includes(kind) ?? false,
	) as PlaceableOn<K>[];
}

/** The vendor whose connection a package takes: `route53` connects as AWS. Undefined for a package that takes none. */
export function packageVendor(name: string): ProviderId | undefined {
	return isPackage(name) ? PACKAGES[name].vendor : undefined;
}

/**
 * The stage secret a package's key lived in before connections had
 * records, which a placement naming no connection still reads: `neon`
 * reads `NeonApiKey`. Undefined for a package whose vendor kept none.
 */
export function packageLegacySecret(name: string): string | undefined {
	const vendor = packageVendor(name);
	if (!vendor) return undefined;
	const definition = PROVIDERS[vendor];
	return "legacySecret" in definition ? definition.legacySecret : undefined;
}

export type Capability = PackageKind | "dns" | "email" | "source";

/** What connecting a vendor offers: what its packages place, and anything else it is for. */
export function providerCapabilities(id: ProviderId): readonly Capability[] {
	const found = new Set<Capability>();
	for (const name of Object.keys(PROVIDER_PACKAGES) as ProviderPackage[]) {
		if (packageVendor(name) !== id) continue;
		const definition = PACKAGES[name];
		for (const kind of definition.kinds) found.add(kind);
		if (definition.slots.includes("dns")) found.add("dns");
	}
	const vendor = PROVIDERS[id];
	if ("offers" in vendor) for (const offer of vendor.offers) found.add(offer);
	return [...found];
}
