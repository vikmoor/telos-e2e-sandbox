import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle as pgDrizzle } from "drizzle-orm/node-postgres";
import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { drizzle as liteDrizzle } from "drizzle-orm/pglite";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fail, ok } from "../api/index.ts";
import { bindResource, resetResources } from "../internal/runtime/index.ts";
import {
	afterCommit,
	database,
	databaseResourceKey,
	isUniqueViolation,
} from "./index.ts";

// Set only to a disposable PostgreSQL instance. Each suite owns its own table.
const postgresUrl = process.env.TELOS_SAVEPOINT_POSTGRES_URL;
for (const driver of ["Pglite", "Postgres"] as const) {
	describe.skipIf(driver === "Postgres" && !postgresUrl)(
		`savepoints (${driver})`,
		() => {
			const tableName = `telos_savepoint_${crypto.randomUUID().replaceAll("-", "")}`;
			const items = pgTable(tableName, {
				id: integer("id").primaryKey(),
				slug: text("slug").notNull().unique(),
			});
			const db = database(`Savepoint${driver}`, {
				migrations: "./migrations",
				schema: { items },
			});
			let close: () => Promise<void>;
			beforeAll(async () => {
				if (driver === "Pglite") {
					const client = new PGlite();
					await client.waitReady;
					bindResource(
						databaseResourceKey(db.name),
						liteDrizzle({ client, schema: { items } }),
					);
					close = () => client.close();
				} else {
					const pool = new Pool({ connectionString: postgresUrl, max: 4 });
					bindResource(
						databaseResourceKey(db.name),
						pgDrizzle(pool, { schema: { items } }),
					);
					close = () => pool.end();
				}
				await db.execute(
					sql.raw(
						`create table ${tableName} (id integer primary key, slug text not null unique)`,
					),
				);
			});
			beforeEach(() => db.delete(items));
			afterAll(async () => {
				try {
					await db.execute(sql.raw(`drop table if exists ${tableName}`));
				} finally {
					await close?.();
					resetResources();
				}
			});
			const insert = (id: number, slug = String(id)) =>
				db.insert(items).values({ id, slug });
			const ids = async () =>
				(await db.select().from(items).orderBy(items.id)).map((row) => row.id);

			it("requires an enclosing unit of work", async () => {
				await expect(db.savepoint(async () => 1)).rejects.toThrow(
					/active unitOfWork/u,
				);
			});
			it("keeps concurrent units and their savepoint callbacks isolated", async () => {
				const callbacks: number[] = [];
				await Promise.all(
					[1, 2].map((id) =>
						db.unitOfWork(async () => {
							await db.savepoint(async () => {
								await insert(id);
								await afterCommit(() => {
									callbacks.push(id);
								});
							});
							return id === 1 ? fail("rollback") : ok();
						}),
					),
				);
				expect(await ids()).toEqual([2]);
				expect(callbacks).toEqual([2]);
			});
			it("rejects cross-database work inside a savepoint", async () => {
				const other = database("Other", { migrations: "./migrations" });
				await db.unitOfWork(() =>
					db.savepoint(async () => {
						expect(() => other.select()).toThrow(/another database/u);
						await expect(other.unitOfWork(async () => 1)).rejects.toThrow(
							/another database/u,
						);
					}),
				);
			});
			it("rolls back a returned failure and continues the outer transaction", async () => {
				const callbacks: number[] = [];
				await db.unitOfWork(async () => {
					await insert(1);
					await afterCommit(() => {
						callbacks.push(1);
					});
					const result = await db.savepoint(async () => {
						await insert(2);
						await afterCommit(() => {
							callbacks.push(2);
						});
						return fail("rejected");
					});
					expect(result).toMatchObject({ ok: false, kind: "rejected" });
					await insert(3);
					await afterCommit(() => {
						callbacks.push(3);
					});
				});
				expect(await ids()).toEqual([1, 3]);
				expect(callbacks).toEqual([1, 3]);
			});
			it("recovers from a mapped SQL constraint failure", async () => {
				await db.unitOfWork(async () => {
					await insert(1, "unique");
					const result = await db.savepoint(async () => {
						try {
							await insert(2, "unique");
							return ok();
						} catch (error) {
							if (isUniqueViolation(error)) return fail("duplicate");
							throw error;
						}
					});
					expect(result).toMatchObject({ ok: false, kind: "duplicate" });
					await insert(3);
				});
				expect(await ids()).toEqual([1, 3]);
			});
			it("rolls back a thrown SQL error without poisoning the outer transaction", async () => {
				await db.unitOfWork(async () => {
					await insert(1);
					await expect(
						db.savepoint(async () => {
							await insert(1);
						}),
					).rejects.toThrow();
					await insert(2);
				});
				expect(await ids()).toEqual([1, 2]);
			});
			it("supports nested savepoints and only commits callbacks after the outer commit", async () => {
				const callbacks: string[] = [];
				await db.unitOfWork(async () => {
					await db.savepoint(async () => {
						await insert(1);
						await db.savepoint(async () => {
							await insert(2);
							return fail("inner");
						});
						await afterCommit(() => {
							callbacks.push("saved");
						});
						return ok("value");
					});
					expect(callbacks).toEqual([]);
				});
				expect(await ids()).toEqual([1]);
				expect(callbacks).toEqual(["saved"]);
			});
			it("discards successful savepoint changes and hooks when the outer unit rolls back", async () => {
				let ran = false;
				await db.unitOfWork(async () => {
					await db.savepoint(async () => {
						await insert(1);
						await afterCommit(() => {
							ran = true;
						});
					});
					return fail("outer");
				});
				expect(await ids()).toEqual([]);
				expect(ran).toBe(false);
			});
			it("refuses false success when a SQL error was caught without recovery", async () => {
				let ran = false;
				await expect(
					db.unitOfWork(async () => {
						await insert(1);
						await insert(1).catch(() => undefined);
						await afterCommit(() => {
							ran = true;
						});
						return ok("not committed");
					}),
				).rejects.toThrow();
				expect(await ids()).toEqual([]);
				expect(ran).toBe(false);
			});
			it("recovers from false success inside a savepoint", async () => {
				await db.unitOfWork(async () => {
					await insert(1);
					await expect(
						db.savepoint(async () => {
							await insert(1).catch(() => undefined);
							return ok();
						}),
					).rejects.toThrow();
					await insert(2);
				});
				expect(await ids()).toEqual([1, 2]);
			});
			it("rejects overlapping savepoints", async () => {
				await db.unitOfWork(async () => {
					let release!: () => void;
					const gate = new Promise<void>((resolve) => {
						release = resolve;
					});
					const first = db.savepoint(async () => {
						await gate;
						await insert(1);
					});
					try {
						await expect(db.savepoint(async () => 2)).rejects.toThrow(
							/sequentially/u,
						);
					} finally {
						release();
						await first;
					}
				});
				expect(await ids()).toEqual([1]);
			});
		},
	);
}
