import { relative } from "node:path";
import { generate } from "@telos/compiler";
import type { Command } from "../index.ts";

export const gen: Command = {
	name: "gen",
	summary: "Compile declarations and write the generated ~telos modules",
	async run({ root }) {
		const result = generate(root);
		const { manifest } = result;
		console.log(
			`${manifest.app.name}: ${manifest.modules.length} module(s), ${manifest.apis.length} endpoint(s), ${manifest.databases.length} database(s)`,
		);
		for (const path of result.written) {
			console.log(`  wrote ${relative(root, path)}`);
		}
		if (result.written.length === 0) console.log("  up to date");
	},
};
