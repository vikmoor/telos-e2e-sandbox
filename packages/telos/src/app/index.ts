import type { DeclaredFileCollection } from "../files/types.ts";
import type { ModuleDefinition } from "../module/index.ts";
import type { WebApp } from "../web/index.ts";

export type ApplicationDefinition = {
	readonly kind: "application";
	readonly name: string;
	readonly modules: readonly ModuleDefinition[];
	readonly webApps?: readonly WebApp[];
	readonly fileCollections?: readonly DeclaredFileCollection[];
	/**
	 * How the modules are deployed, by runtime name. Each runtime is its own
	 * service and holds the modules listed; every module belongs to exactly
	 * one. Left out, one runtime named `application` holds them all. Web apps
	 * reach the first runtime, which passes on calls to the others.
	 */
	readonly runtimes?: Readonly<Record<string, readonly ModuleDefinition[]>>;
};

type ApplicationOptions = Omit<ApplicationDefinition, "kind" | "modules"> &
	(
		| Pick<ApplicationDefinition, "modules">
		| {
				readonly modules?: never;
				readonly runtimes: NonNullable<ApplicationDefinition["runtimes"]>;
		  }
	);

/** Compose the application. Export as the default of `telos.app.ts`. */
export function defineApplication<const T extends ApplicationOptions>(
	definition: T,
): Readonly<T & Pick<ApplicationDefinition, "kind" | "modules">> {
	if (!/^[a-z][a-z0-9-]*$/u.test(definition.name)) {
		throw new Error(
			`Application name "${definition.name}" must be lowercase kebab-case.`,
		);
	}
	const collections = definition.fileCollections;
	if (
		collections &&
		(!collections.length ||
			collections.some((collection) => collection.kind !== "fileCollection") ||
			new Set(collections.map((collection) => collection.name)).size !==
				collections.length)
	) {
		throw new Error(
			"Register a nonempty list of uniquely named file collections.",
		);
	}
	const modules =
		definition.modules ?? Object.values(definition.runtimes ?? {}).flat();
	const application = Object.assign({}, definition, {
		modules,
		kind: "application" as const,
	});
	return Object.freeze<T & Pick<ApplicationDefinition, "kind" | "modules">>(
		application,
	);
}
