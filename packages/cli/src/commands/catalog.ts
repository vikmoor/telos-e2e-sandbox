import { existsSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import {
	type ApplicationCatalog,
	buildCatalog,
	buildModel,
	catalogPath,
	generate,
	writeCatalog,
} from "@telos/compiler";
import { REQUIREMENTS_STAGE, WORKER_PROTOCOL } from "telos/platform";
import { parseArgs } from "../args.ts";
import { runnerHost, runnerSnapshot } from "../console-runner.ts";
import type { Command } from "../index.ts";

export const catalog: Command = {
	name: "catalog",
	summary:
		"Write the catalog baseline to telos.catalog.json; --check diffs against it, --json prints it",
	async run({ root, args }) {
		const { flags } = parseArgs(args);
		const { manifest } = generate(root);
		if (flags.record === "true") {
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
		if (flags.check === "true") {
			const path = catalogPath(root);
			if (!existsSync(path)) {
				throw new Error(
					`No baseline at ${relative(root, path)}. Run \`telos catalog\` and commit it.`,
				);
			}
			const baseline = JSON.parse(
				readFileSync(path, "utf8"),
			) as ApplicationCatalog;
			const changes = diffCatalog(baseline, buildCatalog(root, manifest));
			if (changes.length === 0) {
				console.log(`catalog matches ${relative(root, path)}`);
				return;
			}
			console.log(`catalog differs from ${relative(root, path)}:`);
			for (const change of changes) console.log(`  ${change}`);
			console.log("  run: telos catalog   (to accept these changes)");
			process.exitCode = 1;
			return;
		}
		const result = writeCatalog(root, manifest);
		if (flags.json === "true") {
			console.log(JSON.stringify(result.catalog, null, "\t"));
			return;
		}
		const { catalog: built } = result;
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
				module.secrets.length ? `secrets: ${module.secrets.join(", ")}` : "",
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
		console.log(
			`  ${result.changed ? "wrote" : "unchanged"} ${relative(root, result.path)}`,
		);
	},
};

function flatten(
	value: unknown,
	path = "",
	out: Map<string, string> = new Map(),
): Map<string, string> {
	if (Array.isArray(value)) {
		for (const [index, item] of value.entries())
			flatten(item, `${path}[${index}]`, out);
	} else if (value && typeof value === "object") {
		for (const [key, item] of Object.entries(value))
			flatten(item, path ? `${path}.${key}` : key, out);
	} else {
		out.set(path, JSON.stringify(value));
	}
	return out;
}

/** Leaf-level differences between two catalogs, ignoring the fingerprints that summarize them. */
export function diffCatalog(
	baseline: ApplicationCatalog,
	current: ApplicationCatalog,
): string[] {
	const before = flatten(baseline);
	const after = flatten(current);
	const changes: string[] = [];
	for (const [path, value] of after) {
		if (path.endsWith("fingerprint")) continue;
		if (!before.has(path)) changes.push(`+ ${path} = ${value}`);
		else if (before.get(path) !== value)
			changes.push(`~ ${path}: ${before.get(path)} -> ${value}`);
	}
	for (const [path, value] of before) {
		if (path.endsWith("fingerprint")) continue;
		if (!after.has(path)) changes.push(`- ${path} = ${value}`);
	}
	return changes;
}
