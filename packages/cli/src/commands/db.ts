import { relative } from "node:path";
import { generate } from "@telos/compiler";
import { openDatabase } from "telos/internal/host";
import { parseArgs } from "../args.ts";
import type { Command } from "../index.ts";
import { planMigration, writeMigration } from "../migrations.ts";

function pickDatabase<T extends { readonly name: string }>(
	databases: readonly T[],
	requested: string | undefined,
): T {
	if (requested) {
		const match = databases.find((database) => database.name === requested);
		if (!match) throw new Error(`No database named "${requested}".`);
		return match;
	}
	const [only] = databases;
	if (!only) throw new Error("The application declares no databases.");
	if (databases.length > 1) {
		throw new Error(
			`Several databases exist (${databases.map((database) => database.name).join(", ")}); pass --database <Name>.`,
		);
	}
	return only;
}

export const db: Command = {
	name: "db",
	summary:
		"Database commands: migrate | make-migration <name> | check  [--database Name]",
	async run({ root, args }) {
		const { flags, positionals } = parseArgs(args);
		const [subcommand, ...rest] = positionals;
		const { manifest } = generate(root);
		switch (subcommand) {
			case "migrate": {
				for (const database of manifest.databases) {
					const { client, applied } = await openDatabase(root, database, {
						kind: "local",
					});
					await client.close();
					console.log(
						`${database.name}: ${applied.length === 0 ? "up to date" : `applied ${applied.join(", ")}`}`,
					);
				}
				return;
			}
			case "make-migration": {
				const [name] = rest;
				if (!name || !/^[a-z0-9_]+$/u.test(name)) {
					throw new Error(
						"Usage: telos db make-migration <snake_case_name> [--database Name]",
					);
				}
				const database = pickDatabase(manifest.databases, flags.database);
				const plan = await planMigration(root, database);
				if (plan.statements.length === 0) {
					console.log(
						`${database.name}: schema and migrations agree; nothing to generate`,
					);
					return;
				}
				const path = writeMigration(root, database, name, plan);
				console.log(
					`created ${relative(root, path)} (${plan.statements.length} statement(s))`,
				);
				return;
			}
			case "check": {
				let drift = false;
				for (const database of manifest.databases) {
					const plan = await planMigration(root, database);
					if (plan.statements.length === 0) {
						console.log(`${database.name}: schema and migrations agree`);
						continue;
					}
					drift = true;
					console.log(
						`${database.name}: schema has changes no migration captures:`,
					);
					for (const statement of plan.statements)
						console.log(`  ${statement}`);
					console.log(
						`  run: telos db make-migration <name>${manifest.databases.length > 1 ? ` --database ${database.name}` : ""}`,
					);
				}
				if (drift) process.exitCode = 1;
				return;
			}
			default:
				throw new Error(
					"Usage: telos db <migrate | make-migration <name> | check>",
				);
		}
	},
};
