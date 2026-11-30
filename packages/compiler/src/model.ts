import type { ApiContract } from "telos/api";

/** Everything the compiler learned about one application. Paths are root-relative POSIX. */
export type ApplicationManifest = {
	readonly version: 1;
	readonly app: { readonly name: string; readonly file: string };
	readonly modules: readonly ModuleManifest[];
	/** How modules are deployed: each runtime holds some of them. One runtime named `application` holds all unless the application says otherwise. The first is the one web apps reach. */
	readonly runtimes: readonly RuntimeManifest[];
	readonly apis: readonly ApiManifest[];
	readonly databases: readonly DatabaseManifest[];
	readonly ports: readonly PortManifest[];
	readonly repositories: readonly NamedDeclaration[];
	readonly readers: readonly NamedDeclaration[];
	readonly secrets: readonly NamedDeclaration[];
	readonly webApps: readonly WebAppManifest[];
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
};

/** A registered declaration: its global name, owner, and module export. */
export type NamedDeclaration = {
	readonly module?: string;
	readonly name: string;
	readonly file: string;
	readonly exportName: string;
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
