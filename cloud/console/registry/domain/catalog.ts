/**
 * The shape of a catalog as the console reads it. Mirrors the compiler's
 * ApplicationCatalog; the console stores the document whole and only
 * depends on these fields.
 */
export type Catalog = {
	readonly version: 1;
	readonly application: string;
	readonly fingerprint: string;
	readonly modules: readonly CatalogModule[];
	readonly databases: readonly {
		readonly name: string;
		readonly module?: string;
		readonly migrations: readonly string[];
		readonly fingerprint: string;
	}[];
	readonly ports: readonly {
		readonly name: string;
		readonly module?: string;
	}[];
	readonly secrets: readonly string[];
	readonly webApps: readonly { readonly name: string; readonly api: string }[];
	readonly routes: readonly {
		readonly method: string;
		readonly path: string;
		readonly address: string;
	}[];
};

export type CatalogModule = {
	readonly name: string;
	readonly endpoints: readonly {
		readonly name: string;
		readonly address: string;
		readonly mode: "query" | "command" | "raw";
		readonly fingerprint: string;
		readonly http?: { readonly method: string; readonly path: string };
	}[];
	readonly databases: readonly string[];
	readonly ports: readonly string[];
	readonly repositories: readonly string[];
	readonly readers: readonly string[];
	readonly secrets: readonly string[];
};

/** Receipts and provider summaries use the control plane's shared contract. */
export type {
	DeploymentReceipt as Receipt,
	ProviderSummary,
} from "telos/platform";

/**
 * A persisted catalog as the current model reads it, without changing its
 * source fingerprint. Earlier catalogs called modules "services" and readers
 * "queries".
 */
export function normalizeCatalog<T extends Catalog>(catalog: T): T {
	const legacy = catalog as T & {
		readonly services?: readonly CatalogModule[];
		readonly layout?: {
			readonly runtimes?: readonly {
				readonly name: string;
				readonly services?: readonly string[];
				readonly modules?: readonly string[];
			}[];
		};
	};
	const owner = <E extends { readonly module?: string }>(entry: E): E => {
		const { service, ...rest } = entry as E & { readonly service?: string };
		const module = rest.module ?? service;
		return (module === undefined ? rest : { ...rest, module }) as E;
	};
	const { services, ...current } = legacy;
	return {
		...current,
		modules: (current.modules ?? services ?? []).map((module) => {
			const { queries, ...kept } = module as CatalogModule & {
				readonly queries?: readonly string[];
			};
			return { ...kept, readers: kept.readers ?? queries ?? [] };
		}),
		databases: (current.databases ?? []).map(owner),
		ports: (current.ports ?? []).map(owner),
		...(legacy.layout?.runtimes
			? {
					layout: {
						...legacy.layout,
						runtimes: legacy.layout.runtimes.map(
							({ services: held, ...runtime }) => ({
								...runtime,
								modules: runtime.modules ?? held ?? [],
							}),
						),
					},
				}
			: {}),
	} as T;
}
