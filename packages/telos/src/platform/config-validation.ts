import {
	CONFIG_SLOTS,
	type ComponentNames,
	type ConfigDocument,
	connectionOptionProblems,
	KNOWN_PROVIDERS,
	type LegacyConfigDocument,
	type LegacyConfigDocumentV2,
	PREVIEW_DEFAULTS,
	type PreviewPolicy,
	type TelosConfig,
	upgradeConfigDocument,
	validatePreviewSettings,
} from "./config-document.ts";
import {
	COMPONENT_PHASES,
	type ComponentKind,
	type EnvironmentConfig,
	KIND_KEYS,
	type PreviewSettings,
} from "./contract.ts";
import { type ProviderSpec, placementOf } from "./placement.ts";
import {
	bindingProblems,
	databaseBindingProblems,
	type ResourceBindings,
} from "./resources.ts";
import { environmentNameProblem, isKebabCase } from "./targets.ts";

const ENVIRONMENT_FIELDS: readonly string[] = [
	"runtimeSettings",
	"tracing",
	"services",
	"bindings",
	"branch",
	"deploy",
	"previews",
];

const KIND_WORD: Readonly<Record<ComponentKind, string>> = {
	database: "databases",
	bucket: "buckets",
	cache: "caches",
	runtime: "runtimes",
	webApp: "web apps",
};

/**
 * Structural checks a document must pass before anything materializes it:
 * environment names, known providers in the right places, resources that
 * exist. Returns the problems rather than throwing, so an editor can show
 * them all.
 */
export function validateConfigDocument(
	document: unknown,
	/** When known, `services` keys must name a declared service and the provider must handle its kind. */
	names?: ComponentNames,
): readonly string[] {
	const problems: string[] = [];
	const raw = document as { version?: unknown } | null;
	if (!raw || typeof raw !== "object") return ["The config must be an object."];
	if (raw.version === 1) {
		const legacy = document as Partial<LegacyConfigDocument>;
		if (legacy.previews && typeof legacy.previews === "object") {
			const from = legacy.previews.from;
			if (
				typeof from !== "string" ||
				!legacy.stages ||
				typeof legacy.stages !== "object" ||
				!(from in legacy.stages)
			)
				problems.push("previews.from must name a declared environment.");
		}
	}
	const doc = upgradeConfigDocument(document, names) as Partial<
		ConfigDocument | LegacyConfigDocumentV2
	>;
	if (doc.version === 2)
		// Nothing else can be judged until the kinds become placements.
		return [
			"This document gives whole kinds (databases, runtimes, webApps) a provider; the application's declared resources are needed to upgrade it. Deploy once, or say what each one runs on by name.",
		];
	if (doc.version !== 5) problems.push("version must be 5.");
	const environments =
		doc.environments && typeof doc.environments === "object"
			? doc.environments
			: undefined;
	if (!environments)
		problems.push(
			"environments must be an object of environment name to environment.",
		);
	const branches = new Map<string, string>();
	for (const [environment, spec] of Object.entries(environments ?? {})) {
		if (!isKebabCase(environment))
			problems.push(
				`Environment name "${environment}" must be lowercase kebab-case.`,
			);
		// A preview prefix is checked below; the pull request pattern is reserved whatever previews are enabled.
		const reserved = environmentNameProblem(environment);
		if (reserved) problems.push(reserved);
		if (!spec || typeof spec !== "object") {
			problems.push(`Environment "${environment}" must be an object.`);
			continue;
		}
		if (!spec.provider)
			problems.push(`Environment "${environment}" needs a provider.`);
		for (const slot of CONFIG_SLOTS) {
			const entry = (spec as Record<string, unknown>)[slot];
			if (entry === undefined) continue;
			const where = `Environment "${environment}" ${slot}`;
			try {
				const { provider: name, options } = placementOf(
					entry as ProviderSpec,
					where,
				);
				const allowed = KNOWN_PROVIDERS[name];
				if (!allowed)
					problems.push(
						`${where}: unknown provider "${name}". Known: ${Object.keys(KNOWN_PROVIDERS).join(", ")}.`,
					);
				else if (!allowed.includes(slot))
					problems.push(`${where}: provider "${name}" cannot be the ${slot}.`);
				problems.push(...connectionOptionProblems(name, options, where));
			} catch (error) {
				problems.push((error as Error).message);
			}
		}
		const services = (spec as { services?: unknown }).services;
		if (services !== undefined) {
			if (!services || typeof services !== "object" || Array.isArray(services))
				problems.push(
					`Environment "${environment}" services must be an object of runtimes and webApps, each mapping service names to providers.`,
				);
			else
				for (const [key, entries] of Object.entries(services)) {
					const kind = COMPONENT_PHASES.find((k) => KIND_KEYS[k] === key);
					if (kind && kind !== "runtime" && kind !== "webApp") {
						problems.push(
							`Environment "${environment}" services.${KIND_KEYS[kind]}: a ${kind} is a resource, not a service; add it from the environment's canvas in Telos Console.`,
						);
						continue;
					}
					if (!kind) {
						problems.push(
							`Environment "${environment}" services.${key}: only runtimes and webApps can be given a provider, then by name.`,
						);
						continue;
					}
					if (
						!entries ||
						typeof entries !== "object" ||
						Array.isArray(entries)
					) {
						problems.push(
							`Environment "${environment}" services.${key} must be an object of service name to provider.`,
						);
						continue;
					}
					for (const [service, entry] of Object.entries(entries)) {
						const where = `Environment "${environment}" services.${key}.${service}`;
						try {
							const { provider: name, options } = placementOf(
								entry as ProviderSpec,
								where,
							);
							problems.push(...connectionOptionProblems(name, options, where));
							const allowed = KNOWN_PROVIDERS[name];
							if (!allowed)
								problems.push(
									`${where}: unknown provider "${name}". Known: ${Object.keys(KNOWN_PROVIDERS).join(", ")}.`,
								);
							else if (!allowed.includes(kind))
								problems.push(
									`${where}: provider "${name}" cannot run ${KIND_WORD[kind]}.`,
								);
							else if (names && !names[KIND_KEYS[kind]].includes(service))
								problems.push(
									`${where}: the application declares no ${KIND_WORD[kind].replace(/s$/u, "")} named "${service}". Declared: ${names[KIND_KEYS[kind]].join(", ") || "none"}.`,
								);
						} catch (error) {
							problems.push((error as Error).message);
						}
					}
				}
		}
		const bindings = (spec as { bindings?: unknown }).bindings;
		problems.push(...bindingProblems(bindings, `Environment "${environment}"`));
		if (names && bindings && typeof bindings === "object") {
			for (const kind of ["database", "bucket", "cache"] as const) {
				const key = KIND_KEYS[kind];
				if (names[key] === undefined) continue;
				for (const declared of Object.keys(
					(bindings as ResourceBindings)[key] ?? {},
				))
					if (!names[key].includes(declared))
						problems.push(
							`Environment "${environment}" bindings.${key}.${declared}: the application declares no ${kind} named "${declared}". Declared: ${names[key].join(", ") || "none"}.`,
						);
			}
		}
		if (names && bindingProblems(bindings, "").length === 0)
			problems.push(
				...databaseBindingProblems(
					names.databases,
					bindings as ResourceBindings | undefined,
					`Environment "${environment}"`,
				),
			);
		if (spec.tracing !== undefined && typeof spec.tracing !== "boolean")
			problems.push(`${environment}: tracing must be a boolean.`);
		if (spec.runtimeSettings !== undefined) {
			if (
				!spec.runtimeSettings ||
				typeof spec.runtimeSettings !== "object" ||
				Array.isArray(spec.runtimeSettings)
			)
				problems.push(`${environment}: runtimeSettings must be an object.`);
			else
				for (const [name, settings] of Object.entries(spec.runtimeSettings)) {
					if (names && !names.runtimes.includes(name))
						problems.push(`${environment}: unknown runtime ${name}.`);
					if (
						!settings ||
						typeof settings !== "object" ||
						Array.isArray(settings)
					) {
						problems.push(
							`${environment}: invalid runtime settings for ${name}.`,
						);
						continue;
					}
					const placement = spec.services?.runtimes?.[name] ?? spec.provider;
					if (!placement?.aws)
						problems.push(
							`${environment}: runtime sizing requires AWS for ${name}.`,
						);
					for (const field of Object.keys(settings))
						if (!["memoryMb", "timeoutSeconds"].includes(field))
							problems.push(
								`${environment}: unknown runtime setting ${field}.`,
							);
					for (const [field, min, max] of [
						["memoryMb", 128, 10240],
						["timeoutSeconds", 1, 900],
					] as const) {
						const value = (settings as Record<string, unknown>)[field];
						if (
							value !== undefined &&
							(typeof value !== "number" ||
								!Number.isInteger(value) ||
								value < min ||
								value > max)
						)
							problems.push(
								`${environment}: ${field} must be a whole number from ${min} to ${max}.`,
							);
					}
				}
		}
		const extra = spec as {
			branch?: unknown;
			deploy?: unknown;
			previews?: unknown;
		};
		if (extra.branch !== undefined) {
			if (typeof extra.branch !== "string" || extra.branch.length === 0)
				problems.push(
					`Environment "${environment}": branch must be a branch name.`,
				);
			else if (branches.has(extra.branch))
				problems.push(
					`Environment "${environment}" tracks branch "${extra.branch}", which "${branches.get(extra.branch)}" already tracks. One environment per branch.`,
				);
			else branches.set(extra.branch, environment);
		}
		if (
			extra.deploy !== undefined &&
			extra.deploy !== "manual" &&
			extra.deploy !== "on-push"
		)
			problems.push(
				`Environment "${environment}": deploy must be "manual" or "on-push".`,
			);
		if (extra.deploy === "on-push" && extra.branch === undefined)
			problems.push(
				`Environment "${environment}": deploy "on-push" needs a branch to watch.`,
			);
		if (extra.previews !== undefined)
			problems.push(
				...validatePreviewSettings(
					extra.previews,
					`Environment "${environment}" previews`,
				),
			);
		for (const key of Object.keys(spec)) {
			if (
				!(CONFIG_SLOTS as readonly string[]).includes(key) &&
				!ENVIRONMENT_FIELDS.includes(key)
			)
				problems.push(`Environment "${environment}": unknown field "${key}".`);
		}
	}
	// Declared names must not collide with any environment's preview prefix.
	for (const [environment, spec] of Object.entries(environments ?? {})) {
		const settings = (spec as { previews?: PreviewSettings }).previews;
		if (!settings || typeof settings !== "object") continue;
		const prefix = settings.prefix ?? PREVIEW_DEFAULTS.prefix;
		for (const other of Object.keys(environments ?? {}))
			if (other.startsWith(prefix))
				problems.push(
					`Environment "${other}" starts with "${prefix}", the preview prefix of "${environment}".`,
				);
	}
	return problems;
}

/** Validate provider instances and environment settings for programmatic deployments. */
export function defineTelosConfig(
	config: Omit<TelosConfig, "environments"> & {
		readonly environments?: TelosConfig["environments"];
		/** @deprecated Use `environments`. */
		readonly stages?: TelosConfig["environments"];
		/** @deprecated Set `previews` on the base environment instead. */
		readonly previews?: PreviewPolicy;
	},
): TelosConfig {
	if (config.host && typeof config.host.state !== "function") {
		throw new Error("defineTelosConfig: host must be a Host.");
	}
	const environments = config.environments ?? config.stages ?? {};
	for (const [environment, entry] of Object.entries(environments)) {
		if (!isKebabCase(environment)) {
			throw new Error(
				`Environment name "${environment}" must be lowercase kebab-case.`,
			);
		}
		const main = entry.provider;
		if (!main || (!main.realize && !main.deploy)) {
			throw new Error(`Environment "${environment}" needs a provider.`);
		}
		if (entry.dns && typeof entry.dns.record !== "function") {
			throw new Error(
				`Environment "${environment}": dns must be a DnsProvider.`,
			);
		}
		for (const key of Object.values(KIND_KEYS)) {
			if ((entry as Record<string, unknown>)[key] !== undefined)
				throw new Error(
					`Environment "${environment}": "${key}" is no longer set per kind. Say what each runtime or web app runs on by name under services, or give the environment one provider.`,
				);
		}
		for (const kind of ["database", "runtime", "webApp"] as const) {
			const key = KIND_KEYS[kind];
			for (const [service, provider] of Object.entries(
				entry.services?.[key] ?? {},
			)) {
				if (!provider || typeof provider.name !== "string") {
					throw new Error(
						`Environment "${environment}": services.${key}.${service} must be a provider.`,
					);
				}
				if (!provider.supports.includes(kind))
					throw new Error(
						`Environment "${environment}": services.${key}.${service} is on provider "${provider.name}", which supports ${provider.supports.join(", ") || "nothing"}.`,
					);
				for (const candidate of [main, provider]) {
					if (!candidate.realize) {
						throw new Error(
							`Environment "${environment}": provider "${candidate.name}" realizes a whole environment by itself and cannot be combined with other providers.`,
						);
					}
				}
			}
		}
	}
	// The deprecated application-level policy becomes the base environment's own settings.
	let folded: Record<string, EnvironmentConfig> = { ...environments };
	if (config.previews) {
		const { from, ...settings } = config.previews;
		// With no environments in code, the document the host keeps declares them; checked there.
		if (Object.keys(environments).length > 0) {
			const base = environments[from];
			if (!base) {
				throw new Error(
					`previews.from names environment "${from}", which is not declared. Declared: ${Object.keys(environments).join(", ") || "none"}.`,
				);
			}
			folded = { ...folded, [from]: { ...base, previews: settings } };
		}
	}
	const branches = new Map<string, string>();
	for (const [environment, entry] of Object.entries(folded)) {
		// A preview prefix is checked below; the pull request pattern is reserved whatever previews are enabled.
		const reserved = environmentNameProblem(environment);
		if (reserved) throw new Error(reserved);
		if (entry.branch !== undefined) {
			const owner = branches.get(entry.branch);
			if (owner)
				throw new Error(
					`Environment "${environment}" tracks branch "${entry.branch}", which "${owner}" already tracks. One environment per branch.`,
				);
			branches.set(entry.branch, environment);
		}
		if (entry.deploy === "on-push" && !entry.branch)
			throw new Error(
				`Environment "${environment}": deploy "on-push" needs a branch.`,
			);
		if (entry.previews) {
			const problems = validatePreviewSettings(
				entry.previews,
				`Environment "${environment}" previews`,
			);
			if (problems.length > 0) throw new Error(problems.join(" "));
			const prefix = entry.previews.prefix ?? PREVIEW_DEFAULTS.prefix;
			for (const other of Object.keys(folded)) {
				if (other.startsWith(prefix)) {
					throw new Error(
						`Environment "${other}" starts with the preview prefix "${prefix}"; declared environments and previews must not overlap.`,
					);
				}
			}
		}
	}
	return {
		...(config.host ? { host: config.host } : {}),
		environments: folded,
	};
}
