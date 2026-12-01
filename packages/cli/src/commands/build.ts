import { statSync } from "node:fs";
import { join, relative } from "node:path";
import { build as runBuild } from "../build.ts";
import type { Command } from "../index.ts";

export const build: Command = {
	name: "build",
	summary: "Bundle every runtime and build every web app into .telos/build",
	async run({ root, generated }) {
		const { manifest, directory } = await runBuild(root, generated);
		console.log(
			`${manifest.application}  catalog ${manifest.catalogFingerprint.slice(0, 12)}`,
		);
		for (const runtime of manifest.runtimes) {
			const size = statSync(join(directory, runtime.entry)).size;
			console.log(
				`  runtime ${runtime.name}  ${runtime.entry}  ${(size / 1024).toFixed(0)} KiB  ${runtime.sha256.slice(0, 12)}`,
			);
		}
		for (const database of manifest.databases)
			console.log(`  database ${database.name}  ${database.migrations}`);
		for (const bucket of manifest.buckets ?? [])
			console.log(`  bucket ${bucket.name}`);
		for (const cache of manifest.caches ?? [])
			console.log(`  cache ${cache.name}`);
		for (const app of manifest.webApps)
			console.log(`  web app ${app.name}  ${app.assets}  api ${app.api}`);
		console.log(`  wrote ${relative(root, join(directory, "manifest.json"))}`);
	},
};
