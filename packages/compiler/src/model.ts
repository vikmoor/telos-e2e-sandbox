import type { ApiContract } from "telos/api";
import type { WireSchema } from "telos/internal/wire";
import type { RegisteredSchedule } from "telos/schedules";

/** Everything the compiler learned about one application. Paths are root-relative POSIX. */
export type ApplicationManifest = {
	readonly version: 1;
	readonly app: { readonly name: string; readonly file: string };
	readonly modules: readonly ModuleManifest[];
	readonly schedules?: readonly RegisteredSchedule[];
	/** How modules are deployed: each runtime holds some of them. One runtime named `application` holds all unless the application says otherwise. The first is the one web apps reach. */
	readonly runtimes: readonly RuntimeManifest[];
	readonly apis: readonly ApiManifest[];
	readonly databases: readonly DatabaseManifest[];
	readonly topics?: readonly TopicManifest[];
	readonly subscriptions?: readonly SubscriptionManifest[];
	readonly ports: readonly PortManifest[];
	readonly repositories: readonly NamedDeclaration[];
	readonly readers: readonly NamedDeclaration[];
	readonly buckets?: readonly NamedDeclaration[];
	readonly auditLogs?: readonly NamedDeclaration[];
	readonly mailers?: readonly MailerManifest[];
	readonly caches?: readonly NamedDeclaration[];
	readonly rateLimits?: readonly NamedDeclaration[];
	readonly locks?: readonly NamedDeclaration[];
	readonly secrets: readonly NamedDeclaration[];
	readonly webApps: readonly WebAppManifest[];
	readonly fileCollections?: readonly NamedDeclaration[];
	readonly hasFileCollections?: true;
};

export type RuntimeManifest = {
	readonly name: string;
	readonly modules: readonly string[];
};

export type ModuleManifest = {
	readonly name: string;
	readonly file: string;
	readonly dependsOn?: readonly string[];
	readonly pureDomain?: true;
};

export type ApiManifest = ApiContract & {
	readonly file: string;
	readonly exportName: string;
	readonly unimplemented?: true;
	readonly explicitOutput?: true;
	readonly httpPending?: true;
	readonly contractUnknown?: true;
};

export type DatabaseManifest = {
	readonly module: string;
	readonly name: string;
	readonly file: string;
	readonly exportName: string;
	/** Root-relative migrations directory. */
	readonly migrations: string;
	readonly auditLogs?: readonly string[];
	readonly events?: true;
};

/** A registered declaration: its global name, owner, and module export. */
export type NamedDeclaration = {
	readonly module?: string;
	readonly name: string;
	readonly file: string;
	readonly exportName: string;
};

export type MailerManifest = NamedDeclaration & {
	readonly database: string;
	readonly senderEnv: string;
	readonly apiKey: string;
};

export type PortManifest = NamedDeclaration & {
	readonly unimplemented?: true;
};

export type WebAppManifest = NamedDeclaration & {
	/** Working directory of the web app, relative to the application root. */
	readonly directory: string;
	/** Path prefix the UI uses to reach the API. */
	readonly api: string;
};

export type TopicManifest = NamedDeclaration & {
	readonly module: string;
	readonly database: string;
	readonly retentionDays: number;
	readonly payload: WireSchema;
};

export type SubscriptionManifest = NamedDeclaration & {
	readonly module: string;
	readonly topic: string;
	readonly maxAttempts: number;
};
