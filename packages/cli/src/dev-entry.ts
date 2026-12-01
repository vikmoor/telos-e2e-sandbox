/**
 * Child process entry for `telos dev`. Boots the generated app with local
 * persistent databases. The parent regenerates the app and supervises restarts.
 */
import { readManifest } from "@telos/compiler";
import { startApp } from "telos/internal/host";
import { parseArgs } from "./args.ts";

const { flags } = parseArgs(process.argv.slice(2));
const root = flags.root;
const port = Number(flags.port ?? 3000);
if (!root) throw new Error("dev-entry requires --root");

const manifest = readManifest(root);
const app = await startApp({ root, manifest, mode: "local" });
const server = Bun.serve({ port, fetch: app.fetch });

if (app.unsetSecrets.length > 0) {
	console.warn(
		`warning: no local value for secret(s) ${app.unsetSecrets.join(", ")}; set one with: telos secret set <Name>`,
	);
}
console.log(
	`${manifest.app.name} listening on http://localhost:${server.port}`,
);
for (const route of app.routes) {
	console.log(
		`  ${(route.method ?? "").padEnd(6)} ${route.path}  →  ${route.address}`,
	);
}

const shutdown = async () => {
	await server.stop(true);
	await app.dispose();
	process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
