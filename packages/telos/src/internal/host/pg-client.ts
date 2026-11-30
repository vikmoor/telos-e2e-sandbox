import type { Pool } from "pg";
import type { MigrationClient } from "./migrate.ts";

/** Adapt a node-postgres pool to the migrator's client interface. */
export function migrationClientFor(pool: Pool): MigrationClient {
	return {
		exec: (sql) => pool.query(sql),
		query: async (sql, params) => {
			const result = await pool.query(sql, params ? [...params] : undefined);
			return { rows: result.rows };
		},
		transaction: async (fn) => {
			const client = await pool.connect();
			try {
				await client.query("begin");
				const result = await fn({
					exec: (sql) => client.query(sql),
					query: async (sql, params) => ({
						rows: (await client.query(sql, params ? [...params] : undefined))
							.rows,
					}),
				});
				await client.query("commit");
				return result;
			} catch (error) {
				await client.query("rollback").catch(() => undefined);
				throw error;
			} finally {
				client.release();
			}
		},
	};
}
