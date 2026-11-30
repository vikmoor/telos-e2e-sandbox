import { resolve } from "node:path";

/**
 * Vite settings for a telos web app: the `~telos` alias to the generated
 * modules, the port telos dev assigns, and a proxy from the app's API prefix
 * to the API. Spread the result into `defineConfig`.
 *
 * ```ts
 * export default defineConfig({ plugins: [react()], ...telosVite(import.meta.dirname) });
 * ```
 */
export function telosVite(
	webAppDirectory: string,
	options: { readonly generated?: string; readonly defaultPort?: number } = {},
) {
	const apiPrefix = process.env.TELOS_API_PREFIX ?? "/api";
	const apiUrl = process.env.TELOS_API_URL ?? "http://localhost:3000";
	const generated =
		options.generated ?? resolve(webAppDirectory, "../.telos/gen/~telos");
	const host = process.env.TELOS_DEV_HOST;
	return {
		resolve: { alias: { "~telos": generated } },
		server: {
			...(host ? { host, allowedHosts: true as const } : {}),
			port: Number(process.env.PORT ?? options.defaultPort ?? 5173),
			strictPort: true,
			proxy: {
				[apiPrefix]: {
					target: apiUrl,
					changeOrigin: true,
					rewrite: (path: string) => path.slice(apiPrefix.length),
				},
			},
		},
	};
}
