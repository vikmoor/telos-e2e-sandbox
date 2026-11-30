/**
 * A web application served beside the API: a directory with its own build
 * tool, reaching the API through the generated `~telos/browser` client.
 * Export it and register it in the application's `webApps` array.
 */
export type WebAppOptions = {
	/** Working directory relative to the application root; defaults to the declaration directory. */
	readonly directory?: string;
	/** Path prefix the UI uses to reach the API, proxied locally and routed in deployment. Default `/api`. */
	readonly api?: string;
	/** How `telos dev` runs the app's dev server, from the web app's working directory. */
	readonly local: {
		readonly command: readonly string[];
		/** Port the dev server listens on. Passed as PORT. */
		readonly port: number;
	};
	/** How `telos build` produces the static assets. Defaults to `bun run build` into `dist`. */
	readonly build?: {
		readonly command?: readonly string[];
		/** Output directory relative to the web app, containing index.html. */
		readonly output?: string;
	};
	/** Serve index.html for unknown paths so client-side routing works. Default true. */
	readonly spa?: boolean;
};

export const WEB_META: unique symbol = Symbol.for("telos.web");

export type WebAppConfig = {
	readonly api: string;
	readonly local: WebAppOptions["local"];
	readonly build: {
		readonly command: readonly string[];
		readonly output: string;
	};
	readonly spa: boolean;
};

export type WebApp<Name extends string = string> = {
	readonly kind: "webApp";
	readonly name: Name;
	readonly api: string;
	readonly [WEB_META]: WebAppConfig;
};

export function webApp<const Name extends string>(
	name: Name,
	options: WebAppOptions,
): WebApp<Name> {
	if (!/^[A-Z][A-Za-z0-9]*$/u.test(name)) {
		throw new Error(`Web app name "${name}" must be PascalCase (e.g. "Shop").`);
	}
	if (
		!options.local?.command?.length ||
		!Number.isInteger(options.local.port)
	) {
		throw new Error(
			`Web app "${name}" must declare local.command and local.port.`,
		);
	}
	const api = options.api ?? "/api";
	if (!api.startsWith("/"))
		throw new Error(`Web app "${name}" api prefix must start with "/".`);
	const config: WebAppConfig = {
		api,
		local: options.local,
		build: {
			command: options.build?.command ?? ["bun", "run", "build"],
			output: options.build?.output ?? "dist",
		},
		spa: options.spa ?? true,
	};
	return Object.freeze({ kind: "webApp", name, api, [WEB_META]: config });
}
