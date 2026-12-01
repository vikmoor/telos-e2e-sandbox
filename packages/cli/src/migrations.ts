import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { DatabaseManifest } from "@telos/compiler";
import type { DrizzleSnapshotJSON } from "drizzle-kit/api";
import { withAuditSchema } from "telos/internal/audit-schema";

const DATABASE_META = Symbol.for("telos.database");

/** Load the Drizzle schema a database declaration carries. */
export async function declaredSchema(
	root: string,
	database: DatabaseManifest,
): Promise<Record<string, unknown>> {
	const module = (await import(resolve(root, database.file))) as Record<
		string,
		unknown
	>;
	const handle = module[database.exportName] as
		| { readonly [key: symbol]: { readonly schema?: Record<string, unknown> } }
		| undefined;
	const schema = handle?.[DATABASE_META]?.schema;
	if (database.auditLogs?.length) return withAuditSchema(schema);
	if (!schema) {
		throw new Error(
			`Database "${database.name}" declares no schema. Pass \`schema\` to database() to generate migrations from it.`,
		);
	}
	return schema;
}

export function migrationFiles(directory: string): readonly string[] {
	if (!existsSync(directory)) return [];
	return readdirSync(directory)
		.filter((name) => /^\d{4}_.*\.sql$/u.test(name))
		.sort();
}

function latestSnapshot(directory: string): DrizzleSnapshotJSON | undefined {
	const meta = join(directory, "meta");
	if (!existsSync(meta)) return undefined;
	const latest = readdirSync(meta)
		.filter((name) => /^\d{4}_snapshot\.json$/u.test(name))
		.sort()
		.at(-1);
	return latest
		? (JSON.parse(
				readFileSync(join(meta, latest), "utf8"),
			) as DrizzleSnapshotJSON)
		: undefined;
}

export type MigrationPlan = {
	readonly statements: readonly string[];
	readonly current: DrizzleSnapshotJSON;
	readonly next: string;
};

/** Diff the declared schema against the last snapshot. Empty statements means no drift. */
export async function planMigration(
	root: string,
	database: DatabaseManifest,
): Promise<MigrationPlan> {
	// Drizzle Kit changes Array.prototype on import. Keep it out of serve and PDF validation.
	const { generateDrizzleJson, generateMigration } = await import(
		"drizzle-kit/api"
	);
	const directory = resolve(root, database.migrations);
	const schema = await declaredSchema(root, database);
	const previous = latestSnapshot(directory) ?? generateDrizzleJson({});
	const current = generateDrizzleJson(schema, previous.id);
	const statements = await generateMigration(previous, current);
	const last = migrationFiles(directory)
		.at(-1)
		?.match(/^(\d{4})_/u)?.[1];
	const next = String((last ? Number(last) : -1) + 1).padStart(4, "0");
	return { statements, current, next };
}

export type MigrationCheck = { readonly database: string } & (
	| { readonly status: "ok" }
	| { readonly status: "drift"; readonly statements: readonly string[] }
	| { readonly status: "error"; readonly detail: string }
);

export async function checkMigrations(
	root: string,
	databases: readonly DatabaseManifest[],
): Promise<readonly MigrationCheck[]> {
	const checks: MigrationCheck[] = [];
	for (const database of databases) {
		try {
			const { statements } = await planMigration(root, database);
			checks.push(
				statements.length === 0
					? { database: database.name, status: "ok" }
					: { database: database.name, status: "drift", statements },
			);
		} catch (error) {
			checks.push({
				database: database.name,
				status: "error",
				detail: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return checks;
}

/** Write the migration SQL and its snapshot. Returns the SQL file path. */
export function writeMigration(
	root: string,
	database: DatabaseManifest,
	name: string,
	plan: MigrationPlan,
): string {
	const directory = resolve(root, database.migrations);
	mkdirSync(join(directory, "meta"), { recursive: true });
	const sqlPath = join(directory, `${plan.next}_${name}.sql`);
	writeFileSync(
		sqlPath,
		`${plan.statements.join("\n--> statement-breakpoint\n")}\n`,
	);
	writeFileSync(
		join(directory, "meta", `${plan.next}_snapshot.json`),
		`${JSON.stringify(plan.current, null, "\t")}\n`,
	);
	return sqlPath;
}
