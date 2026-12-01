import {
	CONNECTION_REFERENCE,
	connectionId,
	isConnectionKey,
	legacyProviderSecret,
	qualifyConnection,
} from "./connections.ts";
import {
	COMPONENT_PHASES,
	type ComponentKind,
	type ComponentProviders,
	type DeployPolicy,
	type EnvironmentConfig,
	KIND_KEYS,
	type KindKey,
	type PreviewDatabaseRule,
	type PreviewSettings,
	type ServiceProviders,
} from "./contract.ts";
import type { Host } from "./host.ts";
import { type ProviderSpec, readPlacement } from "./placement.ts";
import {
	isProviderId,
	PROVIDER_PACKAGES,
	PROVIDERS,
	packageLegacySecret,
	packageUses,
	packageVendor,
} from "./providers.ts";
import type { ResourceBindings } from "./resources.ts";
import { isKebabCase } from "./targets.ts";

/**
 * An application-level preview policy (document version 1, and the
 * deprecated `defineTelosConfig` option): one base stage for every preview,
 * folded into that stage's `previews` settings when read.
 */
export type PreviewPolicy = {
	/** The declared stage previews copy providers and secrets from. */
	readonly from: string;
	/** Stage-name prefix that marks a preview. Default "pr-". */
	readonly prefix?: string;
	/** How long a preview lives after its last deploy: "<n>h" or "<n>d". Default "7d". */
	readonly ttl?: string;
	/** Stable preview URLs behind the base stage's shared front door: `https://{stage}.preview.example.com`. */
	readonly url?: string;
};

/** The URL of one preview under a `previews.url` pattern. */
export function previewUrl(pattern: string, stage: string): string {
	return pattern.replaceAll("{stage}", stage);
}

/** The wildcard-able domain under a `previews.url` pattern: everything after `{stage}.`. */
export function previewDomain(pattern: string): string {
	const match = /^https:\/\/\{stage\}\.([a-z0-9-]+(?:\.[a-z0-9-]+)+)\/?$/u.exec(
		pattern,
	);
	if (!match?.[1]) {
		throw new Error(
			`previews.url "${pattern}" must look like https://{stage}.preview.example.com: https, {stage} as the whole first label, no path.`,
		);
	}
	return match[1];
}

export const PREVIEW_DEFAULTS = {
	prefix: "pr-",
	ttl: "7d",
	data: "fork",
} as const;

/** What a preview gets for one database resource: its own rule, else the previews' `data`, else the default. */
export function previewDataRule(
	settings: Pick<PreviewSettings, "data" | "databases"> | undefined,
	resource: string,
): PreviewDatabaseRule {
	return (
		settings?.databases?.[resource] ?? settings?.data ?? PREVIEW_DEFAULTS.data
	);
}

/** Problems with one environment's preview settings, as data. */
export function validatePreviewSettings(
	settings: unknown,
	where: string,
): readonly string[] {
	const problems: string[] = [];
	if (!settings || typeof settings !== "object" || Array.isArray(settings))
		return [`${where} must be an object; {} enables previews with defaults.`];
	const preview = settings as Partial<PreviewSettings>;
	if (
		preview.prefix !== undefined &&
		(typeof preview.prefix !== "string" || !isKebabCase(preview.prefix))
	)
		problems.push(`${where}.prefix must be lowercase kebab-case.`);
	if (preview.ttl !== undefined) {
		try {
			ttlHours(String(preview.ttl));
		} catch (error) {
			problems.push((error as Error).message);
		}
	}
	if (preview.url !== undefined) {
		try {
			previewDomain(String(preview.url));
		} catch (error) {
			problems.push((error as Error).message);
		}
	}
	if (
		preview.data !== undefined &&
		preview.data !== "fork" &&
		preview.data !== "fresh"
	)
		problems.push(`${where}.data must be "fork" or "fresh".`);
	if ((preview as { readonly branches?: unknown }).branches !== undefined)
		problems.push(retiredBranchesProblem(where));
	if (
		preview.max !== undefined &&
		(typeof preview.max !== "number" ||
			!Number.isInteger(preview.max) ||
			preview.max < 1)
	)
		problems.push(`${where}.max must be a whole number of at least 1.`);
	if (preview.databases !== undefined) {
		if (
			!preview.databases ||
			typeof preview.databases !== "object" ||
			Array.isArray(preview.databases)
		)
			problems.push(`${where}.databases must map resources to a rule.`);
		else
			for (const [resource, rule] of Object.entries(preview.databases))
				if (rule !== "fork" && rule !== "fresh" && rule !== "share")
					problems.push(
						`${where}.databases.${resource} must be "fork", "fresh", or "share".`,
					);
	}
	for (const key of Object.keys(preview))
		if (
			![
				"prefix",
				"ttl",
				"url",
				"data",
				"databases",
				"branches",
				"max",
			].includes(key)
		)
			problems.push(`${where}: unknown field "${key}".`);
	return problems;
}

/** Hours in a TTL such as "36h" or "7d". */
export function ttlHours(ttl: string): number {
	const match = /^(\d+)([hd])$/u.exec(ttl);
	if (!match) {
		throw new Error(
			`TTL "${ttl}" must be a whole number of hours or days, such as "36h" or "7d".`,
		);
	}
	const amount = Number(match[1]);
	if (amount <= 0) throw new Error(`TTL "${ttl}" must be positive.`);
	return match[2] === "d" ? amount * 24 : amount;
}

export type TelosConfig = {
	/** Where telos keeps state, secrets, and receipts for environments that do not run on this machine. Absent means this machine. */
	readonly host?: Host;
	/** Environments declared in code. Omit (or leave empty) to take them from the config document the host keeps instead. */
	readonly environments: Readonly<Record<string, EnvironmentConfig>>;
};

/** An environment as data: what `EnvironmentConfig` is in code. */
export type EnvironmentSpec = {
	/** Emit structured runtime spans on deployment. */
	readonly tracing?: boolean;
	/** Runtime sizing is independent of what the runtime runs on. */
	readonly runtimeSettings?: Readonly<
		Record<
			string,
			{ readonly memoryMb?: number; readonly timeoutSeconds?: number }
		>
	>;
	/** The provider every runtime and web app runs on unless `services` says otherwise. */
	readonly provider: ProviderSpec;
	readonly dns?: ProviderSpec;
	/** What each declared runtime or web app runs on, by kind then name; each wins over `provider`. Databases are reached through `bindings`. */
	readonly services?: ServiceProviders<ProviderSpec>;
	/** Which resource answers each declared name. A name with no entry is answered by the resource of the same name. */
	readonly bindings?: ResourceBindings;
	readonly branch?: string;
	readonly deploy?: DeployPolicy;
	readonly previews?: PreviewSettings;
};

/** What an environment is made of, by declared name, for checks a document must pass against the application. */
export type ComponentNames = {
	readonly buckets?: readonly string[];
	readonly caches?: readonly string[];
	readonly runtimes: readonly string[];
	readonly databases: readonly string[];
	readonly webApps: readonly string[];
};

/**
 * A project's environments as a document the host keeps and the console
 * edits.
 */
export type ConfigDocument = {
	readonly version: 5;
	readonly environments: Readonly<Record<string, EnvironmentSpec>>;
	readonly updatedAt?: string;
};

/** Document version 3: as version 4, but `resources.databases` may place databases. Upgraded on read by dropping those placements. */
export type LegacyConfigDocumentV3 = {
	readonly version: 3;
	readonly environments: Readonly<Record<string, LegacyEnvironmentSpecV4>>;
	readonly updatedAt?: string;
};

/** An environment in document versions 3 and 4: services are placed under `resources`. */
export type LegacyEnvironmentSpecV4 = Omit<EnvironmentSpec, "services"> & {
	readonly resources?: ComponentProviders<ProviderSpec>;
};

/** Document version 4: as version 5, with `resources` for `services`. Upgraded on read by renaming the field. */
export type LegacyConfigDocumentV4 = {
	readonly version: 4;
	readonly environments: Readonly<Record<string, LegacyEnvironmentSpecV4>>;
	readonly updatedAt?: string;
};

/** An environment in document version 2: a provider per kind, and placements by bare resource name. */
export type LegacyEnvironmentSpec = Omit<EnvironmentSpec, "services"> & {
	readonly databases?: ProviderSpec;
	readonly runtimes?: ProviderSpec;
	readonly webApps?: ProviderSpec;
	readonly resources?: Readonly<Record<string, ProviderSpec>>;
};

/** Document version 2. Upgrading it needs the application's declared names. */
export type LegacyConfigDocumentV2 = {
	readonly version: 2;
	readonly environments: Readonly<Record<string, LegacyEnvironmentSpec>>;
	readonly updatedAt?: string;
};

/** Document version 1: stages plus one application-level preview policy. */
export type LegacyConfigDocument = {
	readonly version: 1;
	readonly stages: Readonly<Record<string, LegacyEnvironmentSpec>>;
	readonly previews?: PreviewPolicy;
	readonly updatedAt?: string;
};

/** A document as a host stores it or a deploy froze it, in any version. Read it through `upgradeConfigDocument`. */
export type StoredConfigDocument =
	| ConfigDocument
	| LegacyConfigDocumentV4
	| LegacyConfigDocumentV3
	| LegacyConfigDocumentV2
	| LegacyConfigDocument;

/** The environments a stored document configures, in any version. */
export function configuredEnvironments(
	stored: StoredConfigDocument | undefined,
): readonly string[] {
	if (!stored || typeof stored !== "object") return [];
	const environments =
		"stages" in stored
			? stored.stages
			: (stored as { readonly environments?: unknown }).environments;
	return environments && typeof environments === "object"
		? Object.keys(environments)
		: [];
}

const KIND_LISTS = ["databases", "runtimes", "webApps"] as const;

/** Whether a document still places whole kinds on providers, which only the application's declared names can turn into placements. */
export function needsComponentNames(document: unknown): boolean {
	return legacyEnvironments(document).some((spec) =>
		KIND_LISTS.some(
			(key) => (spec as Record<string, unknown>)[key] !== undefined,
		),
	);
}

/** The environments of a version 1 or 2 document, as objects; nothing for other shapes. */
function legacyEnvironments(document: unknown): readonly object[] {
	const doc = document as { version?: unknown } | null;
	if (!doc || typeof doc !== "object") return [];
	const environments =
		doc.version === 1
			? (doc as Partial<LegacyConfigDocument>).stages
			: doc.version === 2
				? (doc as Partial<LegacyConfigDocumentV2>).environments
				: undefined;
	return Object.values(environments ?? {}).filter(
		(spec) => !!spec && typeof spec === "object",
	) as readonly object[];
}

/**
 * Bring a document to version 5, one step per version: 1 turns stages into
 * environments and folds its preview policy into the `from` environment;
 * 2 turns providers per kind into placements by name, which needs `names`
 * (without them it comes back as version 2 for validation to judge); 3
 * drops database placements; 4 renames `resources` to `services`. Anything
 * unrecognized is returned as is.
 */
export function upgradeConfigDocument(
	document: unknown,
	names?: ComponentNames,
): unknown {
	return withoutRetiredSettings(upgradeShape(document, names));
}

/** What `previews.branches` is answered with wherever a setting is written. */
function retiredBranchesProblem(where: string): string {
	return `${where}.branches is not supported: previews are made for pull requests. Remove it.`;
}

/**
 * Drop retired settings (`previews.branches`) from a version 5 document, so
 * a stored or frozen one that carries them still reads; every writer
 * refuses them (`retiredSettingProblems`).
 */
function withoutRetiredSettings(document: unknown): unknown {
	const doc = document as Partial<ConfigDocument> | null;
	if (
		!doc ||
		typeof doc !== "object" ||
		doc.version !== 5 ||
		!doc.environments ||
		typeof doc.environments !== "object"
	)
		return document;
	const carries = (spec: unknown) =>
		!!spec &&
		typeof spec === "object" &&
		!!(spec as { previews?: unknown }).previews &&
		typeof (spec as { previews?: unknown }).previews === "object" &&
		"branches" in (spec as { previews: object }).previews;
	if (!Object.values(doc.environments).some(carries)) return document;
	return {
		...doc,
		environments: Object.fromEntries(
			Object.entries(doc.environments).map(([name, spec]) => {
				if (!carries(spec)) return [name, spec];
				const { branches: _retired, ...previews } =
					spec.previews as PreviewSettings & { readonly branches?: unknown };
				return [name, { ...spec, previews }];
			}),
		),
	};
}

/** Retired settings a written document may not carry, though a stored one is still read with them (`withoutRetiredSettings`). */
export function retiredSettingProblems(document: unknown): readonly string[] {
	if (!document || typeof document !== "object") return [];
	const doc = document as {
		readonly version?: unknown;
		readonly stages?: unknown;
		readonly environments?: unknown;
	};
	const environments = doc.version === 1 ? doc.stages : doc.environments;
	if (!environments || typeof environments !== "object") return [];
	return Object.entries(environments).flatMap(([name, spec]) => {
		const previews = (spec as { previews?: unknown } | null)?.previews;
		return previews &&
			typeof previews === "object" &&
			(previews as { branches?: unknown }).branches !== undefined
			? [retiredBranchesProblem(`Environment "${name}" previews`)]
			: [];
	});
}

/** The shape steps of `upgradeConfigDocument`. */
function upgradeShape(document: unknown, names?: ComponentNames): unknown {
	let doc = document as
		| Partial<LegacyConfigDocument>
		| Partial<LegacyConfigDocumentV2>
		| Partial<LegacyConfigDocumentV3>
		| Partial<LegacyConfigDocumentV4>
		| Partial<ConfigDocument>
		| null;
	if (!doc || typeof doc !== "object") return document;
	if (doc.version === 1) {
		const legacy = doc as Partial<LegacyConfigDocument>;
		const stages =
			legacy.stages && typeof legacy.stages === "object" ? legacy.stages : {};
		const environments: Record<string, LegacyEnvironmentSpec> = { ...stages };
		const policy = legacy.previews;
		if (
			policy &&
			typeof policy === "object" &&
			typeof policy.from === "string"
		) {
			const base = environments[policy.from];
			if (base) {
				const { from: _from, ...settings } = policy;
				environments[policy.from] = { ...base, previews: settings };
			}
		}
		doc = {
			version: 2,
			environments,
			...(legacy.updatedAt ? { updatedAt: legacy.updatedAt } : {}),
		} satisfies LegacyConfigDocumentV2;
	}
	if (doc.version === 2) {
		if (needsComponentNames(doc) && !names) return doc;
		doc = placedByName(doc as Partial<LegacyConfigDocumentV2>, names);
	}
	if (doc.version === 3) {
		const v3 = doc as Partial<LegacyConfigDocumentV3>;
		// A malformed environments value is left for validation to report.
		if (!v3.environments || typeof v3.environments !== "object") {
			doc = { ...v3, version: 4 } as Partial<LegacyConfigDocumentV4>;
		} else {
			const environments: Record<string, LegacyEnvironmentSpecV4> = {};
			for (const [name, spec] of Object.entries(v3.environments)) {
				const listed = (spec as { resources?: unknown } | null)?.resources;
				if (!listed || typeof listed !== "object" || Array.isArray(listed)) {
					environments[name] = spec;
					continue;
				}
				const { resources: _resources, ...fields } = spec;
				const { databases: _databases, ...resources } =
					listed as ComponentProviders<ProviderSpec>;
				environments[name] = {
					...fields,
					...(Object.keys(resources).length > 0 ? { resources } : {}),
				};
			}
			doc = { ...v3, version: 4, environments } as LegacyConfigDocumentV4;
		}
	}
	if (doc.version !== 4) return doc;
	const v4 = doc as Partial<LegacyConfigDocumentV4>;
	if (!v4.environments || typeof v4.environments !== "object")
		return { ...v4, version: 5 };
	const environments: Record<string, EnvironmentSpec> = {};
	for (const [name, spec] of Object.entries(v4.environments)) {
		if (!spec || typeof spec !== "object" || !("resources" in spec)) {
			environments[name] = spec as EnvironmentSpec;
			continue;
		}
		const { resources, ...fields } = spec;
		environments[name] = {
			...fields,
			...(resources !== undefined ? { services: resources } : {}),
		} as EnvironmentSpec;
	}
	return { ...v4, version: 5, environments } as ConfigDocument;
}

/** The version 2 to 3 step: providers per kind and placements by bare name become placements by kind then name. */
function placedByName(
	v2: Partial<LegacyConfigDocumentV2>,
	names: ComponentNames | undefined,
): LegacyConfigDocumentV3 {
	const source =
		v2.environments && typeof v2.environments === "object"
			? v2.environments
			: {};
	const environments: Record<string, LegacyEnvironmentSpecV4> = {};
	for (const [name, spec] of Object.entries(source)) {
		if (!spec || typeof spec !== "object") {
			environments[name] = spec as LegacyEnvironmentSpecV4;
			continue;
		}
		const { databases, runtimes, webApps, resources: flat, ...fields } = spec;
		const resources: {
			[K in KindKey]?: Record<string, ProviderSpec>;
		} = {};
		const put = (key: KindKey, resource: string, entry: ProviderSpec) => {
			const map = resources[key] ?? {};
			if (!map[resource]) map[resource] = entry;
			resources[key] = map;
		};
		// Placements by bare name go under every kind that declares the name and the provider can fill.
		for (const [resource, entry] of Object.entries(flat ?? {})) {
			const provider = readPlacement(entry)?.provider ?? "";
			const allowed = KNOWN_PROVIDERS[provider];
			const kinds = COMPONENT_PHASES.filter(
				(kind) =>
					(names?.[KIND_KEYS[kind]] ?? []).includes(resource) &&
					(!allowed || allowed.includes(kind)),
			);
			// Without names there is nothing to check against: keep the name under every kind the provider can fill.
			for (const kind of kinds.length > 0 || names
				? kinds
				: COMPONENT_PHASES.filter((kind) => allowed?.includes(kind) ?? true))
				put(KIND_KEYS[kind], resource, entry);
		}
		const place = (kind: ProviderSpec | undefined, key: KindKey) => {
			if (!kind) return;
			for (const resource of names?.[key] ?? []) put(key, resource, kind);
		};
		place(databases, "databases");
		place(runtimes, "runtimes");
		place(webApps, "webApps");
		environments[name] = {
			...fields,
			...(Object.keys(resources).length > 0 ? { resources } : {}),
		} as LegacyEnvironmentSpecV4;
	}
	return {
		version: 3,
		environments,
		...(v2.updatedAt ? { updatedAt: v2.updatedAt } : {}),
	};
}

/** The environment-level provider slots a document may fill. Everything else is placed per resource. */
export const CONFIG_SLOTS = ["provider", "dns"] as const;
export type ConfigSlot = (typeof CONFIG_SLOTS)[number];

/** Providers a document may name, by package suffix, and what each may be: an environment's provider, a resource's, or its DNS. Derived from `PROVIDER_PACKAGES`. */
export const KNOWN_PROVIDERS: Readonly<
	Record<string, readonly (ConfigSlot | ComponentKind)[]>
> = Object.fromEntries(
	Object.keys(PROVIDER_PACKAGES).map((name) => [name, packageUses(name) ?? []]),
);

/** The connection a provider spec names, qualified, or undefined when it names none. Route 53 connects as AWS. */
export function connectionReference(
	name: string,
	options: Readonly<Record<string, unknown>>,
): string | undefined {
	const provider = packageVendor(name) ?? name;
	if (!isProviderId(provider)) return undefined;
	if (typeof options.connection === "string")
		return qualifyConnection(provider, options.connection);
	// An AWS spec may name its connection as `account`.
	if (provider === "aws" && typeof options.account === "string")
		return connectionId("aws", options.account);
	return undefined;
}

/**
 * The workspace connection a provider spec may take its credential from at
 * deploy time, or undefined when it takes none. A spec naming a connection
 * takes that one; one naming a secret takes the connection that secret
 * refers to (`connection:<id>`, or a provider secret such as
 * `NeonApiKeyWork`); one naming neither falls back to the provider's
 * default connection (`neon`). A stage secret of that name answers first,
 * so this says which connection the spec may use, not that it does.
 */
export function specConnection(spec: unknown): string | undefined {
	const placement = readPlacement(spec);
	if (!placement) return undefined;
	const reference = connectionReference(placement.provider, placement.options);
	if (reference) return reference;
	const vendor = packageVendor(placement.provider);
	if (!vendor) return undefined;
	const definition = PROVIDERS[vendor];
	const secret =
		"option" in definition ? placement.options[definition.option] : undefined;
	if (typeof secret === "string") {
		if (isConnectionKey(secret)) return secret.slice("connection:".length);
		const legacy = legacyProviderSecret(secret);
		return legacy ? connectionId(legacy.provider, legacy.name) : undefined;
	}
	return packageLegacySecret(placement.provider) ? vendor : undefined;
}

/** One provider spec a stored document places, and where. */
export type DocumentSpec = {
	readonly environment: string;
	/** Where in the environment: `provider`, `dns`, or a path such as `services.runtimes.Reports`. */
	readonly slot: string;
	readonly spec: unknown;
};

/**
 * Every provider spec a stored document places, in any version, read as
 * stored without upgrading: each environment's `provider`, `dns`, and each
 * service's. Database placements are left out, since reading drops them.
 */
export function documentSpecs(stored: unknown): readonly DocumentSpec[] {
	if (!stored || typeof stored !== "object") return [];
	const doc = stored as {
		readonly version?: unknown;
		readonly stages?: unknown;
		readonly environments?: unknown;
	};
	const environments = doc.version === 1 ? doc.stages : doc.environments;
	if (!environments || typeof environments !== "object") return [];
	const found: DocumentSpec[] = [];
	const object = (value: unknown): Readonly<Record<string, unknown>> =>
		value && typeof value === "object" && !Array.isArray(value)
			? (value as Readonly<Record<string, unknown>>)
			: {};
	for (const [environment, raw] of Object.entries(environments)) {
		const spec = object(raw);
		const add = (slot: string, value: unknown) => {
			if (value !== undefined) found.push({ environment, slot, spec: value });
		};
		add("provider", spec.provider);
		add("dns", spec.dns);
		if (doc.version === 1 || doc.version === 2) {
			// Kind-wide providers, and placements by bare name.
			add("runtimes", spec.runtimes);
			add("webApps", spec.webApps);
			for (const [name, value] of Object.entries(object(spec.resources)))
				add(`resources.${name}`, value);
			continue;
		}
		// Version 3 and 4 listed services under `resources`; 5 under `services`.
		const field =
			doc.version === 3 || doc.version === 4 ? "resources" : "services";
		for (const [key, byName] of Object.entries(object(spec[field]))) {
			if (key === "databases") continue;
			for (const [name, value] of Object.entries(object(byName)))
				add(`${field}.${key}.${name}`, value);
		}
	}
	return found;
}

export function connectionOptionProblems(
	name: string,
	options: Readonly<Record<string, unknown>>,
	where: string,
): string[] {
	const problems: string[] = [];
	const provider = packageVendor(name) ?? name;
	if (options.connection === undefined) return problems;
	if (!isProviderId(provider))
		problems.push(`${where}: provider "${name}" has no connections.`);
	else if (
		typeof options.connection !== "string" ||
		!CONNECTION_REFERENCE.test(options.connection)
	)
		problems.push(
			`${where}: connection must be a name such as "work" or "${provider}:work".`,
		);
	else if (
		options.connection.includes(":") &&
		!options.connection.startsWith(`${provider}:`)
	)
		problems.push(`${where}: connection must belong to ${provider}.`);
	if (
		options.account !== undefined ||
		options.assumeRole !== undefined ||
		options.apiKeySecret !== undefined ||
		options.tokenSecret !== undefined
	)
		problems.push(
			`${where}: connection cannot be combined with account or explicit credentials.`,
		);
	return problems;
}
