import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const LEDGER = "telos_migrations";

/** The slice of a Postgres client the migrator needs. PGlite satisfies it directly; see pg-client.ts for node-postgres. */
export interface MigrationClient {
	exec(sql: string): Promise<unknown>;
	query<Row>(
		sql: string,
		params?: readonly unknown[],
	): Promise<{ readonly rows: Row[] }>;
	transaction<T>(
		fn: (tx: Pick<MigrationClient, "exec" | "query">) => Promise<T>,
	): Promise<T>;
}

export function listMigrationFiles(directory: string): readonly string[] {
	if (!existsSync(directory)) return [];
	return readdirSync(directory)
		.filter((name) => name.endsWith(".sql"))
		.sort();
}

/** Apply pending `*.sql` files in name order, each in its own transaction. */
export async function applyMigrations(
	client: MigrationClient,
	directory: string,
): Promise<readonly string[]> {
	await client.exec(
		`create table if not exists ${LEDGER} (name text primary key, applied_at timestamptz not null default now())`,
	);
	const applied = new Set(
		(
			await client.query<{ name: string }>(`select name from ${LEDGER}`)
		).rows.map((row) => row.name),
	);
	const done: string[] = [];
	for (const name of listMigrationFiles(directory)) {
		if (applied.has(name)) continue;
		const sql = readFileSync(join(directory, name), "utf8");
		await client.transaction(async (tx) => {
			await tx.exec(sql);
			await tx.query(`insert into ${LEDGER} (name) values ($1)`, [name]);
		});
		done.push(name);
	}
	return done;
}

export async function appliedMigrations(
	client: MigrationClient,
): Promise<readonly string[]> {
	const exists = await client.query<{ present: boolean }>(
		"select to_regclass($1) is not null as present",
		[LEDGER],
	);
	if (!exists.rows[0]?.present) return [];
	return (
		await client.query<{ name: string }>(
			`select name from ${LEDGER} order by name`,
		)
	).rows.map((row) => row.name);
}

/** Truncate every user table in the public schema, keeping the migration ledger. */
export async function truncateAll(client: MigrationClient): Promise<void> {
	const tables = (
		await client.query<{ tablename: string }>(
			"select tablename from pg_tables where schemaname = 'public' and tablename <> 'telos_migrations'",
		)
	).rows.map((row) => `"${row.tablename}"`);
	if (tables.length === 0) return;
	await client.exec(
		`truncate table ${tables.join(", ")} restart identity cascade`,
	);
}
