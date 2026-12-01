import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type * as pulumi from "@pulumi/pulumi";
import {
	type BucketAccess,
	type CacheAccess,
	COMPONENT_PHASES,
	type ComponentKind,
	type DatabaseAccess,
	type DeploymentPlan,
	type EnvironmentConfig,
	KIND_KEYS,
	type KindKey,
	type PreviewContext,
	type Provider,
	type RealizedOutputs,
} from "telos/platform";

export type ProgramOptions = {
	readonly root: string;
	readonly stage: string;
	readonly plan: DeploymentPlan;
	readonly entry: EnvironmentConfig;
	readonly buildDirectory: string;
	readonly stageDirectory: string;
	readonly secrets: Readonly<Record<string, string>>;
	readonly readSecret: (name: string) => string;
	readonly log: (message: string) => void;
	/** Set when previews share the base stage's ingress. */
	readonly previews?: PreviewContext;
	/**
	 * The access of the resource bound to each declared database. The
	 * program creates no databases: they are resources with stacks of their
	 * own, and the application only connects to them and migrates them.
	 */
	readonly databases: Readonly<Record<string, DatabaseAccess>>;
	readonly buckets?: Readonly<Record<string, BucketAccess>>;
	readonly caches?: Readonly<Record<string, CacheAccess>>;
};

/** Anything with the three resource lists: a plan or a stage shape. */
export type Kinded = {
	readonly runtimes: readonly { readonly name: string }[];
	readonly databases: readonly { readonly name: string }[];
	readonly buckets?: readonly { readonly name: string }[];
	readonly caches?: readonly { readonly name: string }[];
	readonly webApps: readonly { readonly name: string }[];
};

/** Which kinds a stage actually has resources of. */
export function presentKinds(shape: Kinded): readonly ComponentKind[] {
	return COMPONENT_PHASES.filter(
		(kind) => (shape[KIND_KEYS[kind]]?.length ?? 0) > 0,
	);
}

const KIND_WORD: Readonly<Record<ComponentKind, string>> = {
	database: "databases",
	bucket: "buckets",
	cache: "caches",
	runtime: "runtimes",
	webApp: "web apps",
};

/** The provider for one declared component: its own placement, else the environment's provider. */
export function providerForComponent(
	entry: EnvironmentConfig,
	kind: ComponentKind,
	name: string,
): Provider {
	const placed =
		kind === "bucket" || kind === "cache"
			? undefined
			: entry.services?.[KIND_KEYS[kind]]?.[name];
	const provider = placed ?? entry.provider;
	if (!provider.supports.includes(kind)) {
		throw new Error(
			placed
				? `Provider "${provider.name}" cannot realize ${KIND_WORD[kind]} (it supports ${provider.supports.join(", ") || "nothing"}), so it cannot take ${name}.`
				: `Provider "${provider.name}" cannot realize ${KIND_WORD[kind]} (it supports ${provider.supports.join(", ") || "nothing"}). Run ${name} on another provider: { provider: ${provider.name}(...), services: { ${KIND_KEYS[kind]}: { ${name}: <provider> } } }.`,
		);
	}
	return provider;
}

/** One provider, the kinds it realizes, and the components of each kind it owns, by name. */
export type Assignment = {
	readonly provider: Provider;
	/** Whether this is the environment's own provider, which keeps plain resource names. */
	readonly main: boolean;
	readonly kinds: readonly ComponentKind[];
	readonly names: Readonly<
		Record<"runtimes" | "databases" | "webApps", readonly string[]> &
			Partial<Record<"buckets" | "caches", readonly string[]>>
	>;
};

/** A provider that realizes a whole stage by itself, outside Pulumi: this machine. It keeps its own databases. */
export function isWholeStage(provider: Provider): boolean {
	return Boolean(provider.deploy && !provider.realize);
}

/**
 * Each provider an environment's application uses with what it owns, in
 * phase order of first appearance. Databases are absent unless one provider
 * runs the whole stage: everywhere else a database is a resource of its
 * own, bound to the application rather than placed by it.
 */
export function assignProviders(
	entry: EnvironmentConfig,
	shape: Kinded,
): readonly Assignment[] {
	const assignments: {
		provider: Provider;
		main: boolean;
		kinds: ComponentKind[];
		names: Record<"runtimes" | "databases" | "webApps", string[]> &
			Partial<Record<"buckets" | "caches", string[]>>;
	}[] = [];
	const whole = isWholeStage(entry.provider);
	for (const kind of COMPONENT_PHASES) {
		if (kind !== "runtime" && kind !== "webApp" && !whole) continue;
		const key = KIND_KEYS[kind];
		for (const resource of shape[key] ?? []) {
			const provider = providerForComponent(entry, kind, resource.name);
			let assignment = assignments.find((a) => a.provider === provider);
			if (!assignment) {
				assignment = {
					provider,
					main: provider === entry.provider,
					kinds: [],
					names: { runtimes: [], databases: [], webApps: [] },
				};
				assignments.push(assignment);
			}
			if (!assignment.kinds.includes(kind)) assignment.kinds.push(kind);
			assignment.names[key] ??= [];
			assignment.names[key].push(resource.name);
		}
	}
	return assignments;
}

/** The plan (or shape) with only the resources an assignment owns. */
export function sliceFor<T extends Kinded>(plan: T, assignment: Assignment): T {
	const keep = (key: KindKey) =>
		(plan[key] ?? []).filter((resource) =>
			assignment.names[key]?.includes(resource.name),
		);
	return {
		...plan,
		runtimes: keep("runtimes"),
		databases: keep("databases"),
		...(plan.buckets ? { buckets: keep("buckets") } : {}),
		...(plan.caches ? { caches: keep("caches") } : {}),
		webApps: keep("webApps"),
	} as T;
}

/** The plan (or shape) with only the given kinds populated. */
export function slicePlan<T extends Kinded>(
	plan: T,
	kinds: readonly ComponentKind[],
): T {
	return {
		...plan,
		runtimes: kinds.includes("runtime") ? plan.runtimes : [],
		databases: kinds.includes("database") ? plan.databases : [],
		...(plan.buckets
			? { buckets: kinds.includes("bucket") ? plan.buckets : [] }
			: {}),
		...(plan.caches
			? { caches: kinds.includes("cache") ? plan.caches : [] }
			: {}),
		webApps: kinds.includes("webApp") ? plan.webApps : [],
	} as T;
}

/** A stable tag for a placed group of resources: their lowercased names joined, short enough for resource names. */
export function groupTag(names: readonly string[]): string {
	const tag = [...names]
		.map((name) => name.toLowerCase().replace(/[^a-z0-9]+/gu, ""))
		.sort()
		.join("-");
	return tag.length > 24 ? tag.slice(0, 24) : tag;
}

/** Stack output names the program emits and the receipt reads. */
export const OUTPUT = {
	databaseUrl: (name: string) => `databaseUrl_${name}`,
	migrated: (name: string) => `migrated_${name}`,
	runtimeTracing: (name: string) => `runtimeTracing_${name}`,
	runtimeUrl: (name: string) => `runtimeUrl_${name}`,
	webAppUrl: (name: string) => `webAppUrl_${name}`,
	details: (provider: string) => `details_${provider}`,
} as const;

const MIGRATE_SCRIPT = `import { migrateDeployed } from "telos/internal/deployed";

const url = process.env.TELOS_DATABASE_URL;
const migrations = process.env.TELOS_MIGRATIONS;
if (!url || !migrations) throw new Error("TELOS_DATABASE_URL and TELOS_MIGRATIONS are required.");
const applied = await migrateDeployed({ url, migrations });
console.log(JSON.stringify(applied));
`;

function migrationsFingerprint(directory: string): string {
	const hash = createHash("sha256");
	let files: string[] = [];
	try {
		files = readdirSync(directory)
			.filter((name) => name.endsWith(".sql"))
			.sort();
	} catch {
		return hash.digest("hex");
	}
	for (const file of files) {
		hash.update(file);
		hash.update("\0");
		hash.update(readFileSync(join(directory, file)));
		hash.update("\0");
	}
	return hash.digest("hex");
}

/**
 * The one Pulumi program for a stage's application. Each kind's provider
 * contributes its resources in phase order; the URLs of the bound databases
 * flow into migrations, which run on the deploying machine as command
 * resources, and everything a runtime needs waits on them. Outputs carry
 * what the receipt records.
 */
export function stageProgram(
	options: ProgramOptions,
): () => Promise<Record<string, unknown>> {
	return async () => {
		const [pulumiSdk, command] = await Promise.all([
			import("@pulumi/pulumi"),
			import("@pulumi/command"),
		]);
		const { plan } = options;
		let upstream: RealizedOutputs = {
			buckets: Object.fromEntries(
				Object.entries(options.buckets ?? {}).map(([name, access]) => [
					name,
					pulumiSdk.output(access),
				]),
			),
			caches: Object.fromEntries(
				Object.entries(options.caches ?? {}).map(([name, access]) => [
					name,
					pulumiSdk.secret(access),
				]),
			),
			databases: Object.fromEntries(
				Object.entries(options.databases).map(([name, access]) => [
					name,
					{
						url: pulumiSdk.secret(access.url),
						...(access.directUrl
							? { directUrl: pulumiSdk.secret(access.directUrl) }
							: {}),
					},
				]),
			),
			runtimes: {},
		};
		const outputs: Record<string, unknown> = {};
		const details: Record<string, Record<string, pulumi.Input<string>>> = {};
		const migrations: pulumi.Resource[] = [];
		const webAppUrls: Record<string, pulumi.Output<string> | undefined> = {};
		const assignments = assignProviders(options.entry, plan);
		if (
			plan.files &&
			assignments.filter((assignment) => assignment.names.runtimes.length > 0)
				.length > 1
		) {
			throw new Error(
				"File collections require all application runtimes to share one runtime provider.",
			);
		}
		for (const kind of presentKinds(plan)) {
			// Every provider with resources of this kind contributes, each seeing only its own.
			const owners = assignments.filter((a) => a.kinds.includes(kind));
			const realizedBy: Record<string, string> = {};
			for (const assignment of owners) {
				const { provider } = assignment;
				// Two instances of one provider realizing the same kind must not collide on
				// resource names: the environment's own provider keeps plain names, the
				// other gets a tag. A different provider needs none.
				const twins = owners.filter(
					(owner) => owner.provider.name === provider.name,
				);
				const group =
					twins.length > 1 && !assignment.main
						? groupTag(assignment.names[KIND_KEYS[kind]] ?? [])
						: undefined;
				if (!provider.realize) {
					throw new Error(
						`Provider "${provider.name}" realizes a whole stage by itself and cannot take part in a composed stage.`,
					);
				}
				const realized = await provider.realize({
					root: options.root,
					stage: options.stage,
					kind,
					...(options.entry.tracing !== undefined
						? { tracing: options.entry.tracing }
						: {}),
					plan: slicePlan(sliceFor(plan, assignment), [kind]),
					buildDirectory: options.buildDirectory,
					stageDirectory: options.stageDirectory,
					secrets: options.secrets,
					readSecret: options.readSecret,
					realized: upstream,
					dependsOn: kind === "runtime" ? [...migrations] : [],
					log: options.log,
					...(group ? { group } : {}),
					...(options.previews ? { previews: options.previews } : {}),
					...(options.entry.dns ? { dns: options.entry.dns } : {}),
				});
				upstream = {
					databases: { ...upstream.databases, ...realized.databases },
					buckets: { ...upstream.buckets, ...realized.buckets },
					caches: { ...upstream.caches, ...realized.caches },
					runtimes: { ...upstream.runtimes, ...realized.runtimes },
				};
				for (const [app, { url }] of Object.entries(realized.webApps ?? {}))
					webAppUrls[app] = url;
				for (const name of assignment.names[KIND_KEYS[kind]] ?? [])
					realizedBy[name] = provider.name;
				if (realized.details) {
					details[provider.name] = {
						...details[provider.name],
						...realized.details,
					};
				}
			}
			const provider = { name: (name: string) => realizedBy[name] ?? "?" };
			if (kind === "database") {
				const script = join(options.stageDirectory, "migrate.ts");
				writeFileSync(script, MIGRATE_SCRIPT);
				for (const database of plan.databases) {
					const realizedDatabase = upstream.databases[database.name];
					if (!realizedDatabase) {
						throw new Error(
							`Database "${database.name}" has no resource bound to it.`,
						);
					}
					outputs[OUTPUT.databaseUrl(database.name)] = pulumiSdk.secret(
						realizedDatabase.url,
					);
					const directory = join(options.buildDirectory, database.migrations);
					const migrate = new command.local.Command(
						`migrate-${database.name}`,
						{
							create: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`,
							dir: options.root,
							environment: {
								TELOS_DATABASE_URL:
									realizedDatabase.directUrl ?? realizedDatabase.url,
								TELOS_MIGRATIONS: directory,
							},
							triggers: [
								migrationsFingerprint(directory),
								realizedDatabase.url,
							],
						},
					);
					migrations.push(migrate);
					outputs[OUTPUT.migrated(database.name)] = migrate.stdout;
				}
			}
			if (kind === "runtime") {
				for (const runtime of plan.runtimes) {
					const realizedRuntime = upstream.runtimes[runtime.name];
					if (!realizedRuntime) {
						throw new Error(
							`Provider "${provider.name(runtime.name)}" realized runtime "${runtime.name}" without returning its URL.`,
						);
					}
					outputs[OUTPUT.runtimeUrl(runtime.name)] = realizedRuntime.url;
					if (realizedRuntime.tracing)
						outputs[OUTPUT.runtimeTracing(runtime.name)] =
							realizedRuntime.tracing;
				}
			}
			if (kind === "webApp") {
				for (const app of plan.webApps) {
					const url = webAppUrls[app.name];
					if (!url) {
						throw new Error(
							`Provider "${provider.name(app.name)}" realized web app "${app.name}" without returning its URL.`,
						);
					}
					outputs[OUTPUT.webAppUrl(app.name)] = url;
				}
			}
		}
		for (const [provider, entries] of Object.entries(details)) {
			outputs[OUTPUT.details(provider)] = pulumiSdk.output(entries);
		}
		return outputs;
	};
}
