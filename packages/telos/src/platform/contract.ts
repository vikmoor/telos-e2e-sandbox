import type * as pulumi from "@pulumi/pulumi";
import type { ControlRequest } from "../internal/runtime/control.ts";
import type { InvocationResult } from "../internal/runtime/invoke.ts";
import type { WebDelivery } from "../web/delivery.ts";
import type { HostCheck } from "./host.ts";
import type { DeploymentReceipt } from "./receipts.ts";
import {
	type BucketAccess,
	type CacheAccess,
	EXTERNAL_PROVIDER,
	type ManagedInstance,
	type ResourceAccess,
	type ResourceBindings,
	type ResourceInstanceRef,
	type ResourceKind,
} from "./resources.ts";

/**
 * The deploy contract: what a build produces, what the control plane plans,
 * and what a provider must implement. Pulumi appears here only as types;
 * this module never loads it.
 */

export type FileStoragePlan = {
	readonly legacyBuckets: readonly string[];
};

/** What `telos build` produced: provider-neutral artifacts a deployer can ship. */
export type BuildManifest = {
	readonly version: 1;
	readonly application: string;
	readonly catalogFingerprint: string;
	readonly files?: FileStoragePlan;
	readonly runtimes: readonly {
		readonly name: string;
		readonly modules: readonly string[];
		/** Build-relative path of the bundle's ESM entry, exporting `fetch` and a default app. */
		readonly entry: string;
		readonly sha256: string;
	}[];
	readonly buckets?: readonly { readonly name: string }[];
	readonly caches?: readonly { readonly name: string }[];
	readonly databases: readonly {
		readonly name: string;
		/** Build-relative migrations directory. */
		readonly migrations: string;
	}[];
	readonly webApps: readonly {
		readonly name: string;
		/** Build-relative asset directory. Static builds include index.html. */
		readonly assets: string;
		readonly api: string;
		readonly spa: boolean;
		readonly server?: {
			readonly entry: string;
			readonly delivery: WebDelivery;
		};
	}[];
};

/** A provider-neutral description of one deployment: the build plus the routing and bindings it needs. */
export type DeploymentPlan = {
	readonly version: 1;
	readonly application: string;
	readonly stage: string;
	readonly catalogFingerprint: string;
	readonly files?: FileStoragePlan;
	readonly runtimes: readonly {
		readonly name: string;
		readonly modules: readonly string[];
		readonly entry: string;
		readonly sha256: string;
		/** Run topic delivery and retention on this runtime. */
		readonly eventWorker?: true;
		readonly subscriptions?: readonly string[];
		readonly schedules?: readonly string[];
		readonly mailers?: readonly string[];
		readonly routes: readonly {
			readonly method: string;
			readonly path: string;
			readonly address: string;
		}[];
	}[];
	readonly buckets?: readonly { readonly name: string }[];
	readonly caches?: readonly { readonly name: string }[];
	readonly databases: readonly {
		readonly name: string;
		readonly migrations: string;
	}[];
	/** Secret names every runtime must receive. */
	readonly secrets: readonly string[];
	readonly webApps: readonly {
		readonly name: string;
		readonly assets: string;
		readonly api: string;
		readonly spa: boolean;
		readonly server?: {
			readonly entry: string;
			readonly delivery: WebDelivery;
		};
		/** The runtime that serves this web app's API. */
		readonly runtime: string;
	}[];
};

/** What a stage asks of one provider: the kinds it realizes and the secrets it needs for them. */
export type ProviderSummary = {
	readonly name: string;
	/** True for the stage's main provider, the one that takes every kind not handed elsewhere. */
	readonly main: boolean;
	readonly kinds: readonly ComponentKind[];
	/** Secrets the provider asks for beyond the app's declared ones, given its slice. */
	readonly requiredSecrets: readonly string[];
};

/** The kinds of service: the deployed parts of the application. */
export type ServiceKind = "runtime" | "webApp";

/**
 * The kinds a provider realizes: every resource kind and every service
 * kind. A stage is made of components, realized in this order: databases,
 * then the runtimes that connect to them, then the web apps that call those.
 */
export type ComponentKind = ResourceKind | ServiceKind;
export const COMPONENT_PHASES: readonly ComponentKind[] = [
	"database",
	"bucket",
	"cache",
	"runtime",
	"webApp",
];

/** The key under which a plan, shape, receipt, or runs-on map lists each component kind. */
export const KIND_KEYS = {
	database: "databases",
	bucket: "buckets",
	cache: "caches",
	runtime: "runtimes",
	webApp: "webApps",
} as const satisfies Readonly<Record<ComponentKind, string>>;
export type KindKey = (typeof KIND_KEYS)[ComponentKind];
/** Service keys and the legacy database key accepted by code-based settings. */
export type ServiceKey = "runtimes" | "webApps" | "databases";

/** Where named services run, by kind then name: `{ runtimes: { Reports: aws } }`. Names are only unique within a kind. */
export type ServiceProviders<T> = {
	readonly [K in ServiceKey]?: Readonly<Record<string, T>>;
};

/** Where named components run, by kind then name, including databases (stored document versions 3 and 4). */
export type ComponentProviders<T> = {
	readonly [K in KindKey]?: Readonly<Record<string, T>>;
};

/** A database's connection details as Pulumi outputs, realized inside the stage program. */
export type DatabaseOutputs = {
	/** What runtimes connect with. */
	readonly url: pulumi.Output<string>;
	/** What migrations connect with, when it differs (a direct rather than pooled endpoint). */
	readonly directUrl?: pulumi.Output<string>;
};

/** Connection details realized so far in the stage program, for the components that come after. */
export type RealizedOutputs = {
	readonly buckets?: Readonly<Record<string, pulumi.Output<BucketAccess>>>;
	readonly caches?: Readonly<Record<string, pulumi.Output<CacheAccess>>>;
	readonly databases: Readonly<Record<string, DatabaseOutputs>>;
	readonly runtimes: Readonly<
		Record<
			string,
			{
				readonly url: pulumi.Output<string>;
				readonly tracing?: "enabled" | "disabled" | "unsupported";
				readonly files?: {
					readonly bucket: pulumi.Output<string>;
					readonly arn: pulumi.Output<string>;
					readonly region: string;
				};
			}
		>
	>;
};

/** What a provider contributes for one component kind, inside the stage's Pulumi program. */
export type RealizeContext = {
	/** Emit structured runtime spans on deployment. */
	readonly tracing?: boolean;
	readonly root: string;
	readonly stage: string;
	readonly kind: ComponentKind;
	/** The plan with only `kind` populated, and only the components of that kind this provider runs (see the environment's `services` placements). */
	readonly plan: DeploymentPlan;
	/**
	 * Set when another provider instance also realizes this kind in the stage and this
	 * one is not the kind's default: a short, stable tag providers append to their
	 * stage-level resource names so two instances of one provider stay apart.
	 */
	readonly group?: string;
	/** Absolute path of the build directory the plan's paths are relative to. */
	readonly buildDirectory: string;
	/** Absolute directory the provider may use for stage-local files. */
	readonly stageDirectory: string;
	/** Secret values for this stage by name. Every planned secret is present. */
	readonly secrets: Readonly<Record<string, string>>;
	/** A provider-level secret the app does not declare. Throws when unset. */
	readonly readSecret: (name: string) => string;
	/** Databases and runtimes realized before this kind. */
	readonly realized: RealizedOutputs;
	/** Resources this kind's resources must wait for: for runtimes, the migrations. */
	readonly dependsOn: readonly pulumi.Resource[];
	readonly log: (message: string) => void;
	/** Present when the config declares previews: whether this stage is their base or one of them, and what the base recorded. */
	readonly previews?: PreviewContext;
	/** Ownership of a separately provisioned project resource. */
	readonly resourceOwnerKind?: "environment" | "preview";
	/** The stage's DNS provider, when the config names one. */
	readonly dns?: DnsProvider;
	/** Set when realizing an instance forked from another, for a provider that forks its kind (`Provider.forks`). */
	readonly fork?: {
		readonly from: ResourceInstanceRef;
		readonly details: Readonly<Record<string, string>>;
		/** Whether the source was itself forked (its `forkOf`). */
		readonly sourceIsFork?: boolean;
		/** This instance's details as last recorded, so provisioning it again never asks for another copy. */
		readonly recorded?: Readonly<Record<string, string>>;
	};
};

/**
 * How a stage relates to previews. The base stage owns what previews share
 * (the front door when `url` is set); a preview attaches to it using what
 * the base's receipt recorded.
 */
export type PreviewContext = {
	/** The base environment: the preview's own, or this stage itself when it is the base. */
	readonly base: string;
	readonly prefix: string;
	readonly role: "base" | "preview";
	/** The `previews.url` pattern, when stable URLs behind a shared front door are wanted. */
	readonly url?: string;
	/** For previews: the base stage's current receipt. Undefined when never deployed. */
	readonly baseReceipt?: DeploymentReceipt;
};

export type Realized = {
	readonly buckets?: RealizedOutputs["buckets"];
	readonly caches?: RealizedOutputs["caches"];
	readonly databases?: Readonly<Record<string, DatabaseOutputs>>;
	readonly runtimes?: RealizedOutputs["runtimes"];
	readonly webApps?: Readonly<
		Record<string, { readonly url: pulumi.Output<string> }>
	>;
	/** Non-secret details for the receipt (resource ids, regions). */
	readonly details?: Readonly<Record<string, pulumi.Input<string>>>;
};

/** For providers that realize a whole stage outside Pulumi, such as this machine. */
export type DeployContext = {
	readonly root: string;
	readonly stage: string;
	readonly plan: DeploymentPlan;
	readonly buildDirectory: string;
	readonly stageDirectory: string;
	readonly secrets: Readonly<Record<string, string>>;
	readonly readSecret: (name: string) => string;
	readonly log: (message: string) => void;
};

export type DeployResult = {
	/** What the provider put up; the control plane adds the target and the databases it migrated. */
	readonly receipt: Omit<DeploymentReceipt, "target" | "databases">;
	/** Where each database ended up, so the control plane can migrate it. */
	readonly databases?: Readonly<
		Record<string, { readonly url: string; readonly directUrl?: string }>
	>;
};

export type DestroyContext = Pick<
	DeployContext,
	"root" | "stage" | "stageDirectory" | "log"
> & {
	readonly receipt: DeploymentReceipt;
	readonly plan?: DeploymentPlan;
};

export type ServeContext = Omit<DeployContext, "secrets" | "readSecret"> & {
	readonly receipt: DeploymentReceipt;
	readonly secrets: Readonly<Record<string, string>>;
};

/** The subset of a plan that secret and preflight questions need, so they can be asked before a build exists. */
export type StageShape = {
	readonly application: string;
	readonly stage: string;
	readonly runtimes: readonly { readonly name: string }[];
	readonly buckets?: readonly { readonly name: string }[];
	readonly caches?: readonly { readonly name: string }[];
	readonly databases: readonly { readonly name: string }[];
	readonly webApps: readonly { readonly name: string }[];
	readonly secrets: readonly string[];
};

export type PreflightContext = {
	readonly shape: StageShape;
	readonly secret: (name: string) => Promise<string | undefined>;
	/** Present when the config declares previews: whether this stage is their base or one of them, and what the base recorded. */
	readonly previews?: PreviewContext;
};

/** Inputs to a resource provisioner that manages its own lifecycle. */
export type ManagedResourceContext = {
	readonly project: string;
	readonly instance: ManagedInstance;
	readonly readSecret: (name: string) => string;
};

export type ManagedResourceProvider = {
	up(context: ManagedResourceContext): Promise<{
		readonly access: ResourceAccess;
		readonly details: Readonly<Record<string, string>>;
	}>;
	destroy(context: ManagedResourceContext): Promise<void>;
};

/**
 * A platform that can realize some kinds of component. A provider that
 * implements `realize` contributes Pulumi resources to the stage's single
 * program; one that implements `deploy` realizes the whole stage by itself
 * and cannot be combined with others. Databases are resources, provisioned
 * on their own stacks rather than in the stage's program.
 */
export interface Provider {
	readonly name: string;
	readonly supports: readonly ComponentKind[];
	/** Provision and remove individual instances outside Pulumi. */
	readonly managedResource?: ManagedResourceProvider;
	/** Managed resource bindings understood by this provider's deployed runtimes. */
	readonly runtimeResources?: readonly ("bucket" | "cache")[];
	/** The resource kinds it can make as a copy of another instance (`RealizeContext.fork`). Must agree with `PROVIDER_PACKAGES`' `forks`. */
	readonly forks?: readonly ResourceKind[];
	/** Secrets this provider needs beyond the app's declared ones, given the slice it owns. */
	requiredSecrets?(shape: StageShape): readonly string[];
	/** Readiness checks for `telos doctor`: tooling, credentials, reachability. */
	preflight?(context: PreflightContext): Promise<readonly HostCheck[]>;
	/** Contribute the resources for one kind to the stage program. Called once per kind this provider owns. */
	realize?(context: RealizeContext): Promise<Realized> | Realized;
	/** Realize the whole stage outside Pulumi. */
	deploy?(context: DeployContext): Promise<DeployResult>;
	/** Run the deployed stage in the foreground until the returned promise resolves. `deploy`-style providers only. */
	serve?(context: ServeContext): Promise<void>;
	/** Authenticated operator invocation; never the public HTTP surface. */
	control?(
		context: ServeContext,
		request: ControlRequest,
	): Promise<InvocationResult>;
	/** Tear down what `deploy` created. Pulumi-realized stages are destroyed by the control plane. */
	destroy?(context: DestroyContext): Promise<void>;
}

/**
 * An environment in code: one provider by default, with any declared
 * service run on another by name. Where each service runs is answered
 * by `services[kind][name]`, else `provider`; there is no third level.
 */
export type EnvironmentConfig = {
	/** Emit structured runtime spans on deployment. */
	readonly tracing?: boolean;
	readonly provider: Provider;
	/** Who holds the environment's DNS zone, for the records shared preview ingress needs. Defaults to the main provider's own DNS (Route 53 on AWS). */
	readonly dns?: DnsProvider;
	/** What declared runtimes and web apps run on, by kind and name, each winning over `provider`. Databases are resources, reached through `bindings`. */
	readonly services?: ServiceProviders<Provider>;
	/** Which resource answers each declared name. A name with no entry is answered by the resource of the same name. */
	readonly bindings?: ResourceBindings;
	/** The Git branch this environment tracks. Pull requests into it get previews of this environment; pushes to it deploy it when `deploy` is "on-push". */
	readonly branch?: string;
	/** Whether a push to `branch` deploys this environment. Default "manual". */
	readonly deploy?: DeployPolicy;
	/** Previews of this environment: set to enable them. Pull requests into `branch` copy this environment. */
	readonly previews?: PreviewSettings;
};

/**
 * Whether pushes to an environment's branch deploy it: a policy, stored as
 * the environment's `deploy` setting. Not why a run exists, which is its
 * `Trigger` in the console.
 */
export type DeployPolicy = "manual" | "on-push";
export type PreviewData = "fork" | "fresh";
/** What a preview gets for one database resource: its own instance, forked or fresh (`PreviewData`), or a share of its base's. */
export type PreviewDatabaseRule = PreviewData | "share";

/** How previews of one environment behave. An empty object enables them with defaults. */
export type PreviewSettings = {
	/** Stage-name prefix for pull request previews. Default "pr-". */
	readonly prefix?: string;
	/** How long a preview lives after its last deploy: "<n>h" or "<n>d". Default "7d". */
	readonly ttl?: string;
	/** Stable preview URLs behind one shared front door owned by this environment: `https://{stage}.preview.example.com`. */
	readonly url?: string;
	/** Fork the environment's data for each preview, or start fresh. Default "fork". */
	readonly data?: PreviewData;
	/**
	 * A rule for one database resource that differs from `data`: fork it,
	 * start it fresh, or `share` the environment's own instance, so the
	 * preview reads and writes the same data and nothing is created for it.
	 */
	readonly databases?: Readonly<Record<string, PreviewDatabaseRule>>;
	/** The most previews of this environment the console makes for pull requests; a pull request beyond it gets none until another closes, and requesting one by hand is refused. No limit when absent. */
	readonly max?: number;
};

export type DnsZone = { readonly id: string; readonly name: string };

export type DnsRecord = {
	readonly zone: DnsZone;
	/** Fully qualified, such as `*.preview.example.com`. */
	readonly name: pulumi.Input<string>;
	readonly type: pulumi.Input<string>;
	readonly value: pulumi.Input<string>;
	/** Seconds. Default 60. */
	readonly ttl?: number;
};

export type DnsContext = {
	readonly stage: string;
	/** Resource-name prefix for anything the provider creates. */
	readonly prefix: string;
	/** A provider-level secret the app does not declare. Throws when unset. */
	readonly readSecret: (name: string) => string;
};

/**
 * Where a stage's DNS records live. Not a component kind: nothing in an
 * application declares DNS. The shared preview ingress asks for a zone and
 * two records, and a stage names who answers with `dns: cloudflare()`.
 */
export interface DnsProvider {
	readonly name: string;
	/** Secrets this provider needs, such as an API token. */
	readonly requiredSecrets?: readonly string[];
	/** The zone holding `domain`: the zone itself or the nearest parent. */
	zone(domain: string, context: DnsContext): Promise<DnsZone>;
	/** One record in the zone, as a resource in the stage program. Returns the record's FQDN. */
	record(
		id: string,
		record: DnsRecord,
		context: DnsContext,
	): { readonly fqdn: pulumi.Output<string> };
}

/** What an external database's provider spec materializes as: a provider that realizes nothing, for code that materializes every instance's provider. */
export const externalDatabaseProvider: Provider = {
	name: EXTERNAL_PROVIDER,
	supports: ["database"],
};
