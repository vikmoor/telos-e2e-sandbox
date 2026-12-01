import type { AnyApiEndpoint } from "../api/index.ts";
import type { Subscription, Topic } from "../events/index.ts";
import type { ScheduleDefinition } from "../schedules/index.ts";

/** Resources retain their own types; composition only needs their identity. */
type Resource<Kind extends string> = {
	readonly kind: Kind;
	readonly name: string;
};

export type ModuleDefinition = {
	readonly kind: "module";
	readonly name: string;
	/** Omitted registration fields discover direct Telos exports in this directory. Defaults to the module directory. */
	readonly discover?: boolean | string;
	readonly endpoints?: Readonly<Record<string, AnyApiEndpoint>> | string;
	readonly schedules?: readonly ScheduleDefinition[];
	/** Other modules whose generated clients this module is allowed to call. */
	readonly dependsOn?: readonly ModuleDefinition[];
	/** When true, files under this module's `domain/` directory may not import I/O, Drizzle, ports, or clients. */
	readonly pureDomain?: true;
	readonly auditLogs?: readonly Resource<"auditLog">[];
	readonly fileCollections?: readonly Resource<"fileCollection">[];
	readonly buckets?: readonly Resource<"bucket">[];
	readonly mailers?: readonly Resource<"mailer">[];
	readonly caches?: readonly Resource<"cache">[];
	readonly rateLimits?: readonly Resource<"rateLimit">[];
	readonly locks?: readonly Resource<"lock">[];
	readonly topics?: readonly Topic<never>[];
	readonly subscriptions?: readonly Subscription[];
	readonly databases?: readonly Resource<"database">[];
	readonly ports?: readonly Resource<"port">[];
	readonly repositories?: readonly Resource<"repository">[];
	readonly readers?: readonly Resource<"reader">[];
	readonly secrets?: readonly Resource<"secret">[];
};

/** Explicitly compose a module. Endpoint keys are its public operation names. */
export function defineModule<const T extends Omit<ModuleDefinition, "kind">>(
	definition: T,
): Readonly<T & { readonly kind: "module" }> {
	if (!/^[a-z][a-z0-9-]*$/u.test(definition.name)) {
		throw new Error(
			`Module name "${definition.name}" must be lowercase kebab-case.`,
		);
	}
	return Object.freeze({ ...definition, kind: "module" as const });
}
