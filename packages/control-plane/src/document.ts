import { createRequire } from "node:module";
import { join } from "node:path";
import {
	COMPONENT_PHASES,
	type ComponentNames,
	type ConfigDocument,
	connectionReference,
	type DnsProvider,
	defineTelosConfig,
	type EnvironmentConfig,
	EXTERNAL_PROVIDER,
	externalDatabaseProvider,
	findConnection,
	type Host,
	KIND_KEYS,
	needsComponentNames,
	PROVIDERS,
	type Provider,
	type ProviderSpec,
	parseConnectionId,
	placementOf,
	providerSpecKey,
	type ServiceProviders,
	type StoredConfigDocument,
	type TelosConfig,
	upgradeConfigDocument,
	usableConnection,
	validateConfigDocument,
} from "telos/platform";

/**
 * Load a provider package by its document name: `@telos/provider-<name>`,
 * resolved from the application so the app's own installed version is used.
 * The package exports a factory named after itself.
 */
async function providerFactory(
	root: string,
	name: string,
): Promise<(options: Record<string, unknown>) => Provider | DnsProvider> {
	// An external database is recorded, never realized: its spec names no package.
	if (name === EXTERNAL_PROVIDER) return () => externalDatabaseProvider;
	if (name === "route53") {
		const aws = (await import(resolvePackage(root, "@telos/provider-aws"))) as {
			route53: (options: Record<string, unknown>) => DnsProvider;
		};
		return aws.route53;
	}
	const module = (await import(
		resolvePackage(root, `@telos/provider-${name}`)
	)) as Record<string, unknown>;
	const factory = module[name];
	if (typeof factory !== "function") {
		throw new Error(
			`@telos/provider-${name} does not export a "${name}" factory.`,
		);
	}
	return factory as (
		options: Record<string, unknown>,
	) => Provider | DnsProvider;
}

function resolvePackage(root: string, name: string): string {
	try {
		return createRequire(join(root, "package.json")).resolve(name);
	} catch {
		try {
			return createRequire(import.meta.url).resolve(name);
		} catch {
			throw new Error(
				`The config names provider "${name.replace("@telos/provider-", "")}" but ${name} is not installed in this app. Add it to the app's dependencies.`,
			);
		}
	}
}

/**
 * The secret name under which a provider reads a connection's API key. The
 * control plane resolves such names from connection records rather than
 * from any stage's secrets, so the key is never copied.
 */
export const CONNECTION_SECRET_PREFIX = "connection:";

export function connectionSecretName(id: string): string {
	return `${CONNECTION_SECRET_PREFIX}${id}`;
}

/** The connection id a synthetic secret name refers to, or undefined for ordinary secrets. */
export function connectionOfSecret(name: string): string | undefined {
	return name.startsWith(CONNECTION_SECRET_PREFIX)
		? name.slice(CONNECTION_SECRET_PREFIX.length)
		: undefined;
}

/**
 * Turn one provider spec into the provider it names: its package's factory
 * called with its options, and any `connection` it references replaced by
 * the credential the workspace holds for it.
 */
export async function materializeProvider(
	entry: ProviderSpec,
	options: {
		readonly root: string;
		readonly host?: Host;
		/** What names the spec in error messages, such as `Environment "dev" provider`. */
		readonly where: string;
	},
): Promise<Provider | DnsProvider> {
	const { where } = options;
	const { provider: name, options: raw } = placementOf(entry, where);
	const reference =
		connectionReference(name, raw) ??
		(name === "upstash" && raw.email === undefined ? "upstash" : undefined);
	const { connection: _connection, account: _account, ...rest } = raw;
	let resolved: Record<string, unknown> = reference ? rest : { ...raw };
	if (reference) {
		const parsed = parseConnectionId(reference);
		if (!parsed)
			throw new Error(`${where}: "${reference}" is not a connection.`);
		const found = options.host
			? await findConnection(options.host, parsed.provider, reference)
			: undefined;
		const record = usableConnection(found);
		if (!record)
			throw new Error(
				found?.provider === "aws" &&
					(found.status === "verified" || found.status === "connected")
					? `${where}: AWS connection "${reference}" is not a verified linked account.`
					: `${where}: connection "${reference}" is not connected. Connect it under Workspace, Connections.`,
			);
		if (record.credential.type === "assume-role") {
			resolved = {
				...rest,
				assumeRole: {
					roleArn: record.credential.roleArn,
					externalId: record.credential.externalId,
				},
			};
		} else if (record.credential.type === "api-key") {
			const definition = PROVIDERS[parsed.provider];
			if (!("option" in definition))
				throw new Error(`${where}: provider "${name}" takes no connection.`);
			resolved = {
				...rest,
				[definition.option]: connectionSecretName(record.id),
				...(name === "upstash" && record.credential.email
					? { email: record.credential.email }
					: {}),
			};
		} else
			throw new Error(
				`${where}: connection "${reference}" cannot be used by provider "${name}".`,
			);
	}
	return (await providerFactory(options.root, name))(resolved);
}

/**
 * An environment of the document that a job does not deploy or remove:
 * listed by name with its settings, so names are classified as they always
 * are (`resolveTarget`, `confirmTarget`), but with no provider made for it
 * and no connection read. Its provider has its package's name and supports
 * nothing, and realizing anything with it throws, saying so.
 */
function unmaterialized(environment: string, spec: ProviderSpec): Provider {
	return {
		name: placementOf(spec, `Environment "${environment}" provider`).provider,
		supports: [],
		realize: () => {
			throw new Error(
				`Environment "${environment}" is not part of this job: only its name and settings were read.`,
			);
		},
	};
}

/**
 * Turn a config document into the `TelosConfig` the control plane runs on:
 * each provider spec becomes a call into its package, each `connection`
 * becomes the credential the workspace holds for it, and the host is the
 * one the application already points at.
 *
 * With `only`, just that environment's providers are made and its
 * connections read: every other environment is listed by name and settings
 * alone (`unmaterialized`), so a connection only another environment uses
 * is never asked for. A console job passes the environment its target
 * needs (an environment's own, a preview's base); the whole document is
 * still validated and kept for its revision.
 */
export async function materializeConfig(
	input: StoredConfigDocument,
	options: {
		readonly root: string;
		readonly host?: Host;
		readonly project?: string;
		/** The application's declared resources, so placements are checked against what exists. */
		readonly names?: ComponentNames;
		/**
		 * The one environment to make providers for; every other is listed
		 * unmaterialized. `null` makes none. All of them when absent.
		 */
		readonly only?: string | null;
	},
): Promise<TelosConfig> {
	if (needsComponentNames(input) && !options.names)
		throw new Error(
			"The config document gives whole kinds a provider; the application's declared resources are needed to read it. Pass them, or say what each one runs on by name.",
		);
	const problems = validateConfigDocument(input, options.names);
	if (problems.length > 0) {
		throw new Error(
			`The config document has problems:\n- ${problems.join("\n- ")}`,
		);
	}
	const document = upgradeConfigDocument(
		input,
		options.names,
	) as ConfigDocument;
	const environments: Record<string, EnvironmentConfig> = {};
	for (const [environment, spec] of Object.entries(document.environments)) {
		if (options.only !== undefined && options.only !== environment) {
			environments[environment] = {
				provider: unmaterialized(environment, spec.provider),
				...(spec.bindings ? { bindings: spec.bindings } : {}),
				...(spec.tracing !== undefined ? { tracing: spec.tracing } : {}),
				...(spec.branch ? { branch: spec.branch } : {}),
				...(spec.deploy ? { deploy: spec.deploy } : {}),
				...(spec.previews ? { previews: spec.previews } : {}),
			};
			continue;
		}
		// One instance per distinct spec (`providerSpecKey`): equal placements, in any option order,
		// share it, are realized together, and get no group tag.
		const instances = new Map<string, Promise<Provider | DnsProvider>>();
		const make = (
			slot: string,
			entry: ProviderSpec | undefined,
		): Promise<Provider | DnsProvider | undefined> => {
			if (!entry) return Promise.resolve(undefined);
			const key = providerSpecKey(entry);
			let pending = instances.get(key);
			if (!pending) {
				pending = construct(slot, entry);
				instances.set(key, pending);
			}
			return pending;
		};
		const construct = (
			slot: string,
			entry: ProviderSpec,
		): Promise<Provider | DnsProvider> =>
			materializeProvider(entry, {
				root: options.root,
				...(options.host ? { host: options.host } : {}),
				where: `Environment "${environment}" ${slot}`,
			});
		const provider = (await make("provider", spec.provider)) as Provider;
		const dns = (await make("dns", spec.dns)) as DnsProvider | undefined;
		const services: {
			-readonly [K in keyof ServiceProviders<Provider>]: Record<
				string,
				Provider
			>;
		} = {};
		for (const kind of COMPONENT_PHASES) {
			// Resource instances are configured independently of service placements.
			if (kind !== "runtime" && kind !== "webApp") continue;
			const key = KIND_KEYS[kind];
			for (const [service, placed] of Object.entries(
				spec.services?.[key] ?? {},
			)) {
				const map = services[key] ?? {};
				map[service] = (await make(
					`services.${key}.${service}`,
					placed,
				)) as Provider;
				services[key] = map;
			}
		}
		for (const [name, sizing] of Object.entries(spec.runtimeSettings ?? {})) {
			const runsOn = spec.services?.runtimes?.[name] ?? spec.provider;
			if (!runsOn.aws)
				throw new Error(`Runtime sizing requires AWS for ${name}`);
			services.runtimes ??= {};
			services.runtimes[name] = (await make(`runtimeSettings.${name}`, {
				aws: { ...runsOn.aws, ...sizing },
			})) as Provider;
		}
		environments[environment] = {
			provider,
			...(dns ? { dns } : {}),
			...(Object.keys(services).length > 0 ? { services } : {}),
			...(spec.bindings ? { bindings: spec.bindings } : {}),
			...(spec.tracing !== undefined ? { tracing: spec.tracing } : {}),
			...(spec.branch ? { branch: spec.branch } : {}),
			...(spec.deploy ? { deploy: spec.deploy } : {}),
			...(spec.previews ? { previews: spec.previews } : {}),
		};
	}
	return defineTelosConfig({
		...(options.host ? { host: options.host } : {}),
		environments,
	});
}
