import {
	buildCatalog,
	buildModel,
	compileApplication,
	generate,
} from "@telos/compiler";
import { REQUIREMENTS_STAGE, WORKER_PROTOCOL } from "telos/platform";
import { parseArgs } from "../args.ts";
import { runnerHost, runnerSnapshot } from "../console-runner.ts";
import type { Command } from "../index.ts";

export const catalog: Command = {
	name: "catalog",
	summary:
		"Print the compiled application catalog; --json prints the full inventory",
	help: "Usage: telos catalog [--json]",
	async run({ root, args }) {
		const { flags, positionals } = parseArgs(args);
		if (
			positionals.length ||
			Object.keys(flags).some((flag) => !["json", "record"].includes(flag))
		)
			throw new Error(
				"Usage: telos catalog [--json]. To compare revisions, use telos diff --against <git-ref>.",
			);
		if (flags.record === "true") {
			const { manifest } = generate(root);
			const snapshot = runnerSnapshot();
			const host = runnerHost();
			if (!snapshot || !host || snapshot.project !== manifest.app.name)
				throw new Error(
					"Recording requirements must run in its console worker.",
				);
			const catalog = buildCatalog(root, manifest);
			await host.records.putCatalog(
				snapshot.project,
				catalog.fingerprint,
				catalog,
			);
			try {
				await host.records.putModel?.(
					snapshot.project,
					catalog.fingerprint,
					buildModel(root),
				);
			} catch {
				// Best-effort domain model snapshot; never block requirements recording.
			}
			await host.secrets.set(
				snapshot.project,
				REQUIREMENTS_STAGE,
				snapshot.runId,
				// The protocol this worker speaks: the console refuses any other.
				JSON.stringify({
					sha: snapshot.sha,
					catalog,
					protocol: WORKER_PROTOCOL,
				}),
			);
			console.log(
				`Read the requirements of ${catalog.application} at ${snapshot.sha}`,
			);
			return;
		}
		const built = buildCatalog(root, compileApplication(root));
		if (flags.json === "true") {
			console.log(JSON.stringify(built, null, "\t"));
			return;
		}
		console.log(
			`${built.application}  fingerprint ${built.fingerprint.slice(0, 12)}`,
		);
		for (const module of built.modules) {
			const owns = [
				module.databases.length
					? `databases: ${module.databases.join(", ")}`
					: "",
				module.repositories.length
					? `repositories: ${module.repositories.join(", ")}`
					: "",
				module.readers.length ? `readers: ${module.readers.join(", ")}` : "",
				module.ports.length ? `ports: ${module.ports.join(", ")}` : "",
				module.buckets?.length ? `buckets: ${module.buckets.join(", ")}` : "",
				module.caches?.length ? `caches: ${module.caches.join(", ")}` : "",
				module.mailers?.length ? `mailers: ${module.mailers.join(", ")}` : "",
				module.secrets.length ? `secrets: ${module.secrets.join(", ")}` : "",
				module.topics?.length
					? `topics: ${module.topics.map(({ name }) => name).join(", ")}`
					: "",
				module.subscriptions?.length
					? `subscriptions: ${module.subscriptions.map(({ name }) => name).join(", ")}`
					: "",
			].filter(Boolean);
			console.log(
				`  module ${module.name}${owns.length ? `  ${owns.join("; ")}` : ""}`,
			);
			for (const endpoint of module.endpoints) {
				const http = endpoint.http
					? `${endpoint.http.method} ${endpoint.http.path}`
					: "internal";
				console.log(
					`    ${endpoint.name.padEnd(10)} ${endpoint.mode.padEnd(8)} ${http}`,
				);
			}
		}
		for (const entry of built.webApps) console.log(`  web app ${entry.name}`);
		for (const runtime of built.layout.runtimes)
			console.log(`  runtime ${runtime.name} (${runtime.modules.join(", ")})`);
		for (const entry of built.ports) {
			console.log(
				`  port ${entry.name}${entry.module ? `  (${entry.module})` : ""}`,
			);
		}
		for (const database of built.databases) {
			console.log(
				`  database ${database.name}  ${database.migrations.length} migration(s)  ${database.fingerprint.slice(0, 12)}`,
			);
		}
	},
};
