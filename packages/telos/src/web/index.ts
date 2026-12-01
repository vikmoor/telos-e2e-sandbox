import { validateDelivery, type WebDelivery } from "./delivery.ts";

export type { TenantBinding, WebDelivery, WebRoute } from "./delivery.ts";

/**
 * A web application served beside the API: a directory with its own build
 * tool, reaching the API through the generated `~telos/browser` client.
 * Export it and register it in the application's `webApps` array.
 */
export type WebAppOptions = {
	/** Working directory relative to the application root; defaults to the declaration directory. */
	readonly directory?: string;
	/** Server builds export a Fetch handler and publish assets separately. */
	readonly mode?: "static" | "server";
	readonly server?: {
		/** Entry relative to the web app, exporting a named fetch(Request) handler. */
		readonly entry: string;
		readonly delivery?: WebDelivery;
	};
	/** Path prefix the UI uses to reach the API, proxied locally and routed in deployment. Default `/api`. */
	readonly api?: string;
	/** How `telos dev` runs the app's dev server, from the web app's working directory. */
	readonly local?: {
		/** Defaults to bun run dev. */
		readonly command?: readonly string[];
		/** Port the dev server listens on. Passed as PORT. Defaults to 5173. */
		readonly port?: number;
	};
	/** How `telos build` produces the static assets. Defaults to `bun run build` into `dist`. */
	readonly build?: {
		readonly command?: readonly string[];
		/** Asset output relative to the web app. Static builds must include index.html. */
		readonly output?: string;
	};
	/** Serve index.html for unknown paths so client-side routing works. Default true. */
	readonly spa?: boolean;
};

export const WEB_META: unique symbol = Symbol.for("telos.web");

export type WebAppConfig = {
	readonly api: string;
	readonly server?: { readonly entry: string; readonly delivery: WebDelivery };
	readonly local: Required<NonNullable<WebAppOptions["local"]>>;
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
	options: WebAppOptions = {},
): WebApp<Name> {
	if (!/^[A-Z][A-Za-z0-9]*$/u.test(name)) {
		throw new Error(`Web app name "${name}" must be PascalCase (e.g. "Shop").`);
	}
	const local = {
		command: options.local?.command ?? ["bun", "run", "dev"],
		port: options.local?.port ?? 5173,
	};
	if (!local.command.length || !Number.isInteger(local.port))
		throw new Error(
			`Web app "${name}" requires a nonempty local.command and an integer local.port.`,
		);
	const api = options.api ?? "/api";
	if (!api.startsWith("/"))
		throw new Error(`Web app "${name}" api prefix must start with "/".`);
	const server = options.server;
	if (options.mode === "server" ? !server?.entry : server !== undefined)
		throw new Error(
			`Web app "${name}" must provide server.entry in server mode only.`,
		);
	const delivery =
		server?.delivery ??
		({
			routes: [
				{ pattern: api, origin: "api" },
				{ pattern: `${api}/*`, origin: "api" },
				{ pattern: "/_astro/*", origin: "assets" },
				{ pattern: "/*", origin: "server" },
			],
		} satisfies WebDelivery);
	if (server) validateDelivery(delivery);
	const config: WebAppConfig = {
		api,
		local,
		build: {
			command: options.build?.command ?? ["bun", "run", "build"],
			output: options.build?.output ?? "dist",
		},
		spa: server ? false : (options.spa ?? true),
		...(server ? { server: { entry: server.entry, delivery } } : {}),
	};
	return Object.freeze({ kind: "webApp", name, api, [WEB_META]: config });
}
