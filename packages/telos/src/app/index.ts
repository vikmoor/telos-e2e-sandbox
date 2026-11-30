import type { ModuleDefinition } from "../module/index.ts";
import type { WebApp } from "../web/index.ts";

export type ApplicationDefinition = {
	readonly kind: "application";
	readonly name: string;
	readonly modules: readonly ModuleDefinition[];
	readonly webApps?: readonly WebApp[];
	/**
	 * How the modules are deployed, by runtime name. Each runtime is its own
	 * service and holds the modules listed; every module belongs to exactly
	 * one. Left out, one runtime named `application` holds them all. Web apps
	 * reach the first runtime, which passes on calls to the others.
	 */
	readonly runtimes?: Readonly<Record<string, readonly ModuleDefinition[]>>;
};

/** Compose the application. Export as the default of `telos.app.ts`. */
export function defineApplication<
	const T extends Omit<ApplicationDefinition, "kind">,
>(definition: T): Readonly<T & { readonly kind: "application" }> {
	if (!/^[a-z][a-z0-9-]*$/u.test(definition.name)) {
		throw new Error(
			`Application name "${definition.name}" must be lowercase kebab-case.`,
		);
	}
	return Object.freeze({ ...definition, kind: "application" as const });
}
