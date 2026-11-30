import { api, fail, ok } from "telos/api";
import { clock } from "telos/clock";
import {
	boundResource,
	COMPONENT_PHASES,
	type ComponentKind,
	type ConfigDocument,
	filedAt,
	KIND_KEYS,
	type KindKey,
	type ProviderSpec,
	placeableOn,
	type ResourceRecord,
	readPlacement,
	targetEnvironment,
	usableConnection,
} from "telos/platform";
import { authorize } from "~registry/access/authorize.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import { readDocument } from "../config/documents.ts";
import { documentRevision, saveSettings } from "../config/settings.ts";
import { connections } from "../connections/store.ts";
import { frozenConfig } from "../deploys/lifecycle.ts";
import { liveDeploy } from "../deploys/live.ts";
import { listRuns } from "../deploys/runs.ts";
import { environmentTarget } from "../environments/target.ts";
import { targetBindings } from "./bindings.ts";
import { type DeclaredComponents, declaredComponents } from "./declared.ts";

/** What the project's code declares, by kind and name: its services and the databases it needs. Null before the requirements are read. */
export const listDeclared = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects/:project/declared",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async (input: {
		readonly project: string;
		readonly environment?: string;
	}) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const declared: DeclaredComponents | null =
			(input.environment
				? await declaredComponents(
						input.project,
						await environmentTarget(input.project, input.environment),
					)
				: undefined) ?? null;
		return ok({ declared });
	},
);

/** What a provider spec says about where something runs, without its credentials. */
const selected = (spec: ProviderSpec | undefined) => {
	const placement = readPlacement(spec);
	const options = placement?.options ?? {};
	return {
		provider: placement?.provider ?? "",
		region: placement?.region ?? "",
		connection: placement?.connection ?? "",
		customCredentials: [
			"profile",
			"assumeRole",
			"apiKeySecret",
			"tokenSecret",
		].some((key) => options[key] !== undefined),
		memoryMb: typeof options.memoryMb === "number" ? options.memoryMb : null,
		timeoutSeconds:
			typeof options.timeoutSeconds === "number"
				? options.timeoutSeconds
				: null,
	};
};

/** The kind a settings key names, or undefined. */
const kindOf = (key: string): ComponentKind | undefined =>
	COMPONENT_PHASES.find((kind) => KIND_KEYS[kind] === key);

/** A declared database's binding: the resource that answers it and how that resource's instance stands. */
export type ResourceBindingView = {
	readonly resource: string;
	/** Whether the binding is written down or falls back to the same name. */
	readonly explicit: boolean;
	readonly status: ResourceRecord["status"] | "missing";
};

/**
 * The application in an environment (or preview): its services, which are
 * its runtimes and web apps, and the databases it declares. For each, what
 * the last deploy realized and what the settings say comes next. Previews
 * read their base environment's settings and cannot set their own.
 *
 * For a service, `target` is what it runs on. A database is bound instead:
 * `binding` names the resource answering it and `target` is where that
 * resource's instance lives, in the preview itself when it has its own and
 * otherwise in its base. It is never editable here.
 */
export const environmentApplication = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects/:project/environments/:environment/application",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async (input: { readonly project: string; readonly environment: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const target = await environmentTarget(input.project, input.environment);
		const [stored, document, receipt, declared] = await Promise.all([
			hostPort.records.getConfig(input.project),
			readDocument(input.project),
			hostPort.records.getReceipt(input.project, input.environment),
			declaredComponents(input.project, target),
		]);
		const base = target.kind === "preview" ? target.environment : undefined;
		const configEnvironment = targetEnvironment(target);
		const spec = document.config?.environments[configEnvironment];
		// The settings the live deploy was frozen with, when a console run made it: what each service runs on now.
		const live = receipt?.runId
			? liveDeploy(await listRuns(), receipt, target)
			: undefined;
		const deployedSpec =
			live?.kind === "run"
				? frozenConfig(live.run)?.environments[configEnvironment]
				: undefined;
		const databaseNames = [
			...new Set([
				...(declared?.databases ?? []),
				...(receipt?.databases ?? []).map((r) => r.name),
			]),
		];
		// The instance behind each declared database, as the deploy resolves it; a preview's own still to be made shows its base's.
		const all = await hostPort.records.listResources(input.project);
		const resolved = await targetBindings({
			project: input.project,
			target,
			config: document.config,
			declared: databaseNames,
			instances: all,
		});
		const instances = new Map<string, ResourceRecord | undefined>();
		for (const binding of resolved.names) {
			if (instances.has(binding.resource)) continue;
			instances.set(
				binding.resource,
				binding.status === "to-create"
					? binding.from
					: binding.status === "conflict"
						? undefined
						: all.find((instance) => filedAt(instance, binding.instance)),
			);
		}
		const declaredParts = COMPONENT_PHASES.flatMap((kind) => {
			const key = KIND_KEYS[kind];
			const names = [
				...new Set([
					...(declared?.[key] ?? []),
					...(receipt?.[key] ?? []).map((r) => r.name),
				]),
			];
			return names.map((name) => {
				const deployed = receipt?.[key].find((r) => r.name === name);
				const known = declared?.[key].includes(name) ?? false;
				const bound =
					kind === "database"
						? boundResource(spec?.bindings, "database", name)
						: undefined;
				const instance = bound ? instances.get(bound) : undefined;
				const own =
					kind === "database" ? undefined : spec?.services?.[key]?.[name];
				const binding: ResourceBindingView | null = bound
					? {
							resource: bound,
							explicit: spec?.bindings?.databases?.[name] !== undefined,
							status: instance?.status ?? "missing",
						}
					: null;
				return {
					name,
					kind,
					known,
					editable: kind !== "database" && !!spec && !base && known,
					binding,
					deployed: deployed
						? {
								provider:
									deployed.provider ??
									(receipt?.provider.includes("+")
										? "unknown"
										: (receipt?.provider ?? "unknown")),
								url: "url" in deployed ? (deployed.url ?? null) : null,
							}
						: null,
					target: bound
						? instance
							? {
									...selected(instance.provider),
									source: "own" as const,
								}
							: null
						: spec
							? {
									...selected(own ?? spec.provider),
									...(kind === "runtime" ? spec.runtimeSettings?.[name] : {}),
									source: own ? ("own" as const) : ("environment" as const),
								}
							: null,
					inherited: selected(spec?.provider),
					/**
					 * What it ran on at the live deploy, in `target`'s terms, when
					 * that is on record (a console deploy's frozen settings); null
					 * otherwise. Compared with `target`, what waits on the next deploy.
					 */
					deployedTarget:
						deployed && deployedSpec && kind !== "database"
							? {
									...selected(
										deployedSpec.services?.[key]?.[name] ??
											deployedSpec.provider,
									),
									...(kind === "runtime"
										? deployedSpec.runtimeSettings?.[name]
										: {}),
									source: deployedSpec.services?.[key]?.[name]
										? ("own" as const)
										: ("environment" as const),
								}
							: null,
				};
			});
		});
		return ok({
			services: declaredParts.filter((part) => part.kind !== "database"),
			databases: declaredParts.filter((part) => part.kind === "database"),
			revision: documentRevision(stored),
			configEnvironment,
			preview: !!base,
			configUpdatedAt: document.config?.updatedAt ?? null,
			deployedAt: receipt?.deployedAt ?? null,
			deployedCatalogFingerprint: receipt?.catalogFingerprint ?? null,
			catalog: declared
				? {
						fingerprint: declared.fingerprint,
						recordedAt: declared.recordedAt,
						sha: declared.sha ?? null,
					}
				: null,
			details: receipt?.details ?? {},
		});
	},
);

type EnvironmentSettings = ConfigDocument["environments"][string];

/**
 * `environment` with one service's placement and sizing set as `input`
 * says, or why it cannot be. Settings the request does not name are kept.
 */
function withServiceRunsOn(
	environment: EnvironmentSettings,
	kind: ComponentKind,
	input: {
		readonly name: string;
		readonly provider: "inherit" | "aws" | "neon";
		readonly connection: string;
		readonly region: string;
		readonly memoryMb?: number | null;
		readonly timeoutSeconds?: number | null;
	},
): EnvironmentSettings | string {
	const key = KIND_KEYS[kind];
	const entries = { ...environment.services?.[key] };
	if (input.provider === "inherit") delete entries[input.name];
	else {
		const previous = entries[input.name] ?? environment.provider;
		if (selected(previous).customCredentials)
			return "This resource uses legacy credentials. Migrate it to a workspace connection before editing.";
		const options = { ...previous[input.provider] };
		if (kind === "runtime") {
			if (input.memoryMb !== undefined) delete options.memoryMb;
			if (input.timeoutSeconds !== undefined) delete options.timeoutSeconds;
		}
		for (const field of [
			"account",
			"connection",
			"profile",
			"assumeRole",
			"apiKeySecret",
			"tokenSecret",
		])
			delete options[field];
		entries[input.name] = {
			[input.provider]: {
				...options,
				region: input.region,
				...(input.connection ? { connection: input.connection } : {}),
			},
		};
	}
	const runtimeSettings = { ...environment.runtimeSettings };
	if (kind === "runtime") {
		const sizing = { ...runtimeSettings[input.name] };
		for (const field of ["memoryMb", "timeoutSeconds"] as const) {
			if (input[field] === null) delete sizing[field];
			else if (input[field] !== undefined) sizing[field] = input[field];
		}
		if (Object.keys(sizing).length) runtimeSettings[input.name] = sizing;
		else delete runtimeSettings[input.name];
	}
	const services = { ...environment.services };
	if (Object.keys(entries).length > 0) services[key] = entries;
	else delete services[key];
	if (Object.keys(services).length > 0)
		return { ...environment, runtimeSettings, services };
	const { services: _none, ...rest } = environment;
	return { ...rest, runtimeSettings };
}

/**
 * Set what one service runs on against the latest document, preserving
 * everything else. "inherit" removes its own entry, so it runs on the
 * environment's provider. A database is not a service: it is a resource
 * added on the environment's canvas and bound by name.
 */
export const setServiceRunsOn = api(
	{
		mode: "command",
		expose: true,
		method: "PUT",
		path: "/projects/:project/environments/:environment/services/:kind/:name",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			noConfig: 404,
			invalidResource: 422,
			invalidConfig: 422,
			conflict: 409,
		},
	},
	async (input: {
		readonly project: string;
		readonly environment: string;
		/** runtimes or webApps. */
		readonly kind: string;
		readonly name: string;
		readonly provider: "inherit" | "aws" | "neon";
		readonly connection: string;
		readonly region: string;
		/** Omit to preserve; null restores the provider default. */
		readonly memoryMb?: number | null;
		readonly timeoutSeconds?: number | null;
		readonly revision: string;
	}) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		if (input.kind === KIND_KEYS.database)
			return fail(
				"invalidResource",
				"Databases are resources. Add a database to the environment, then bind it to the name the application declares.",
			);
		const stored = await hostPort.records.getConfig(input.project);
		if (!stored)
			return fail(
				"noConfig",
				"Configure this environment in the console before editing services.",
			);
		if (documentRevision(stored) !== input.revision)
			return fail(
				"conflict",
				"Configuration changed while this panel was open. Close it, refresh, and try again.",
			);
		const kind = kindOf(input.kind);
		const target = await environmentTarget(input.project, input.environment);
		const names = await declaredComponents(input.project, target);
		if (!kind || !names?.[input.kind as KindKey]?.includes(input.name))
			return fail(
				"invalidResource",
				"This resource is not in the latest recorded catalog.",
			);
		if (target.kind === "preview")
			return fail(
				"invalidResource",
				"A preview runs where its base environment does.",
			);
		const document = await readDocument(input.project);
		if (!document.config)
			return fail(
				"invalidConfig",
				document.problems[0] ?? "This configuration cannot be edited yet.",
			);
		const environment = document.config.environments[input.environment];
		if (!environment)
			return fail(
				"noConfig",
				"No console-managed configuration for this environment.",
			);
		// Only what the provider table says can run this kind by name (AWS today); Neon holds databases, which are not services.
		if (
			input.provider !== "inherit" &&
			!(placeableOn(kind) as readonly string[]).includes(input.provider)
		)
			return fail(
				"invalidConfig",
				"This provider does not support the selected resource type.",
			);
		if (
			input.provider !== "inherit" &&
			!/^[a-z][a-z0-9-]+$/u.test(input.region)
		)
			return fail("invalidConfig", "Select a valid provider region.");
		if (input.provider !== "inherit" && input.connection) {
			const connection = usableConnection(
				await connections.get(input.connection),
			);
			if (connection?.provider !== input.provider)
				return fail(
					"invalidConfig",
					"Choose an available connection for this provider.",
				);
		}
		if (
			(input.memoryMb !== undefined || input.timeoutSeconds !== undefined) &&
			(kind !== "runtime" ||
				(input.provider !== "aws" &&
					!(input.provider === "inherit" && environment.provider.aws)))
		)
			return fail(
				"invalidConfig",
				"Memory and timeout settings apply only to AWS runtimes.",
			);
		const updated = withServiceRunsOn(environment, kind, input);
		if (typeof updated === "string") return fail("invalidConfig", updated);
		const next: ConfigDocument = {
			...document.config,
			updatedAt: clock.iso(),
			environments: {
				...document.config.environments,
				[input.environment]: updated,
			},
		};
		const saved = await saveSettings(input.project, next, input.revision);
		if (!saved.ok) return saved;
		return ok({ saved: true, revision: saved.value.revision });
	},
);
