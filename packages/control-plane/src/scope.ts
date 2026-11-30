import {
	configuredEnvironments,
	type EnvironmentConfig,
	type EnvironmentTarget,
	environmentNameProblem,
	type Host,
	PREVIEW_DEFAULTS,
	type PreviewData,
	type PreviewDatabaseRule,
	type PreviewRemovalRoute,
	type PreviewTarget,
	previewBaseProblem,
	removePreviewAdvice,
	resolveTarget,
	type Target,
	type TelosConfig,
	targetLabel,
	targetStage,
	ttlHours,
} from "telos/platform";

/**
 * Where a preview of `base` is removed by hand: the CLI when its base runs
 * on this machine (or every environment does), else the console.
 * Undefined when the configuration does not say.
 */
export function removalRoute(
	config: TelosConfig,
	base: string,
): PreviewRemovalRoute | undefined {
	const entry = config.environments[base];
	if (entry) return entryRoute(entry);
	const entries = Object.values(config.environments);
	return entries.length > 0 &&
		entries.every((other) => other.provider.name === "local")
		? "cli"
		: undefined;
}

/** Where a preview whose base deploys with `entry` is removed by hand (see `removalRoute`). */
export function entryRoute(entry: EnvironmentConfig): PreviewRemovalRoute {
	return entry.provider.name === "local" ? "cli" : "console";
}

/** What a preview takes from its base: the base's name and its preview settings with defaults filled in. */
export type BasePreviewSettings = {
	/** The base environment the preview copies. */
	readonly base: string;
	readonly ttlHours: number;
	readonly prefix: string;
	readonly url?: string;
	readonly data: PreviewData;
	/** Rules for single database resources that differ from `data`. */
	readonly databases?: Readonly<Record<string, PreviewDatabaseRule>>;
};

/** A stage resolved once: its target, the entry it deploys with, and for a preview its base's settings. Downstream code takes this, not a bare name. */
export type StageScope =
	| {
			readonly target: EnvironmentTarget;
			/** Its own entry. */
			readonly entry: EnvironmentConfig;
			readonly previewSettings?: never;
	  }
	| {
			readonly target: PreviewTarget;
			/** Its base's entry without the settings only an environment has (previews, branch, deploy). */
			readonly entry: EnvironmentConfig;
			/** Where it came from and how its previews behave. */
			readonly previewSettings: BasePreviewSettings;
	  };

/** Environments whose previews are enabled. */
export function previewBases(config: TelosConfig): readonly string[] {
	return Object.entries(config.environments)
		.filter(([, entry]) => entry.previews !== undefined)
		.map(([name]) => name);
}

/** The prefix each environment with previews gives their stage names, for recognizing a preview by its name. */
function previewPrefixes(
	config: TelosConfig,
): readonly { readonly environment: string; readonly prefix: string }[] {
	return previewBases(config).map((environment) => ({
		environment,
		prefix:
			config.environments[environment]?.previews?.prefix ??
			PREVIEW_DEFAULTS.prefix,
	}));
}

/** The settings a preview of `base` would take, or undefined when `base` has no previews. */
export function basePreviewSettings(
	config: TelosConfig,
	base: string,
	overrides: { readonly ttl?: string } = {},
): BasePreviewSettings | undefined {
	const settings = config.environments[base]?.previews;
	if (!settings) return undefined;
	return {
		base,
		ttlHours: ttlHours(overrides.ttl ?? settings.ttl ?? PREVIEW_DEFAULTS.ttl),
		prefix: settings.prefix ?? PREVIEW_DEFAULTS.prefix,
		...(settings.url ? { url: settings.url } : {}),
		data: settings.data ?? PREVIEW_DEFAULTS.data,
		...(settings.databases ? { databases: settings.databases } : {}),
	};
}

/** What a stage name refers to by the configuration alone. Code that can read the host's preview records uses `stageTarget`. */
export function configTarget(
	config: TelosConfig,
	stage: string,
	from?: string,
): Target {
	return resolveTarget(stage, {
		environments: Object.keys(config.environments),
		previews: [],
		...(from ? { base: from } : {}),
		prefixes: previewPrefixes(config),
	});
}

/**
 * What a stage name refers to, given the declared environments, a base
 * named by `from`, the project's preview records, and the prefix rule. A
 * base that contradicts a preview's record is refused (`previewBaseProblem`).
 */
export async function stageTarget(
	config: TelosConfig,
	host: Host,
	project: string,
	stage: string,
	from?: string,
	/**
	 * What the caller does with the target. `deploy` refuses a configured
	 * environment that has a preview's name; `remove` addresses that
	 * preview, so a collision can always be repaired by removing it;
	 * `inspect` (the default) resolves as `resolveTarget` says.
	 */
	use: "deploy" | "remove" | "inspect" = "inspect",
): Promise<Target> {
	const declared = Object.keys(config.environments);
	const environments =
		declared.length > 0 ? declared : await documentEnvironments(host, project);
	const previews = await host.records.listPreviews(project);
	const target = resolveTarget(stage, {
		environments,
		previews,
		...(from ? { base: from } : {}),
		prefixes: previewPrefixes(config),
	});
	const record = previews.find((preview) => preview.name === stage);
	// A configuration that declares an environment under an existing preview's name: the name is the preview's.
	if (target.kind === "environment" && record) {
		if (use === "remove")
			return { kind: "preview", name: stage, environment: record.environment };
		if (use === "deploy")
			throw new Error(
				`${environmentNameProblem(stage, [record])} Deploying it as an environment is refused: remove the preview first (close its pull request, or ${removePreviewAdvice(stage, removalRoute(config, record.environment))}), or rename the environment in the configuration.`,
			);
	}
	// A preview's base is fixed by its record; a named base never overrides it.
	const problem = previewBaseProblem(
		target,
		record,
		record && removalRoute(config, record.environment),
	);
	if (problem) throw new Error(problem);
	return target;
}

/**
 * A target resolved before it reached here (a console run's), checked
 * against the records rather than classified again. Refused when the
 * records say the stage is something else:
 *
 * - a stage that is not the target's;
 * - an environment where a preview record has its name: deploying it is
 *   refused as `stageTarget` refuses it, and removing it would tear down
 *   the preview's application, so the preview is removed as a preview;
 * - a preview where the configuration declares an environment of its
 *   name: deploying it is refused, and so is removing it unless a preview
 *   record of that name says it exists (a removal then addresses the
 *   preview, as `stageTarget` does);
 * - a preview whose record names another base (`previewBaseProblem`).
 */
export async function confirmTarget(
	config: TelosConfig,
	host: Host,
	project: string,
	stage: string,
	target: Target,
	use: "deploy" | "remove",
): Promise<Target> {
	if (targetStage(target) !== stage)
		throw new Error(
			`This run is for ${targetLabel(target)}, not stage "${stage}".`,
		);
	const record = await host.records.getPreview(project, stage);
	const route = record && removalRoute(config, record.environment);
	if (target.kind === "environment" && record)
		throw new Error(
			use === "deploy"
				? `${environmentNameProblem(stage, [record])} Deploying it as an environment is refused: remove the preview first (close its pull request, or ${removePreviewAdvice(stage, route)}), or rename the environment in the configuration.`
				: `${environmentNameProblem(stage, [record])} This removal is of environment ${stage}, and would tear down the preview's application: it is refused. To remove the preview, ${removePreviewAdvice(stage, route)}.`,
		);
	if (target.kind === "preview") {
		const declared = Object.keys(config.environments);
		const environments =
			declared.length > 0
				? declared
				: await documentEnvironments(host, project);
		if (environments.includes(stage) && (use === "deploy" || !record))
			throw new Error(
				`"${stage}" is configured as an environment${record ? `, and is also ${targetLabel({ kind: "preview", name: stage, environment: record.environment })}` : ", and no preview of that name is on record"}: ${use === "deploy" ? "deploying" : "removing"} ${targetLabel(target)} is refused. ${record ? `Remove the preview first (${removePreviewAdvice(stage, route)}), or rename the environment in the configuration.` : "Remove the environment as an environment."}`,
			);
	}
	const problem = previewBaseProblem(target, record, route);
	if (problem) throw new Error(problem);
	return target;
}

/** The environment names the host's config document declares. */
async function documentEnvironments(
	host: Host,
	project: string,
): Promise<readonly string[]> {
	return configuredEnvironments(await host.records.getConfig(project));
}

/**
 * The scope of a target under `config`: an environment's own entry, or a
 * preview's base entry and settings. Refused for an undeclared environment,
 * and for a preview of an environment without previews unless removing it.
 * A preview whose base is not declared is refused either way: nothing says
 * which provider it was made with.
 */
export function scopeFor(
	config: TelosConfig,
	target: Target,
	overrides: { readonly ttl?: string } = {},
	use: "deploy" | "remove" | "inspect" = "inspect",
): StageScope {
	if (target.kind === "environment") {
		const entry = config.environments[target.name];
		if (!entry) {
			const bases = previewBases(config);
			const previews = bases.length
				? ` Previews: ${bases.map((base) => `${config.environments[base]?.previews?.prefix ?? PREVIEW_DEFAULTS.prefix}<name> of ${base}`).join(", ")}, or telos preview create <name> --from <environment>.`
				: "";
			throw new Error(
				`No environment "${target.name}". Declared: ${Object.keys(config.environments).join(", ") || "none"}.${previews}`,
			);
		}
		return { target, entry };
	}
	const base = config.environments[target.environment];
	if (!base && use === "remove")
		throw new Error(
			`Preview ${target.name} cannot be removed with this configuration: its base environment "${target.environment}" is not declared in it, so the provider the preview was made with is unknown. Declare ${target.environment} again with the provider it had, then remove the preview.`,
		);
	const previewSettings =
		basePreviewSettings(config, target.environment, overrides) ??
		(base && use === "remove"
			? {
					base: target.environment,
					ttlHours: ttlHours(PREVIEW_DEFAULTS.ttl),
					prefix: PREVIEW_DEFAULTS.prefix,
					data: PREVIEW_DEFAULTS.data,
				}
			: undefined);
	if (!base || !previewSettings)
		throw new Error(
			`Environment "${target.environment}" has no previews enabled, so "${target.name}" cannot be a preview of it.`,
		);
	const { previews: _own, branch: _branch, deploy: _deploy, ...copied } = base;
	return { target, entry: copied, previewSettings };
}

/** Resolve a stage name once (see `stageTarget`, and its `use`) to its scope. */
export async function resolveScope(
	config: TelosConfig,
	host: Host,
	project: string,
	stage: string,
	from?: string,
	overrides: { readonly ttl?: string } = {},
	use: "deploy" | "remove" | "inspect" = "inspect",
): Promise<StageScope> {
	return scopeFor(
		config,
		await stageTarget(config, host, project, stage, from, use),
		overrides,
		use,
	);
}

/** The entry a stage deploys with, by the configuration alone (see `configTarget`). */
export function stageConfig(
	config: TelosConfig,
	stage: string,
): EnvironmentConfig {
	return scopeFor(config, configTarget(config, stage)).entry;
}
