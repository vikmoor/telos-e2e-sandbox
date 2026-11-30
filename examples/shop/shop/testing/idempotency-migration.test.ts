import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { database, databaseResourceKey } from "telos/database";
import { bindResource, resetResources } from "telos/internal/runtime";
import { expect, it, vi } from "vitest";

it("preserves replay of existing business requests when adopting the framework ledger", async () => {
	const client = new PGlite();
	const db = database("MigrationTest", {
		migrations: "./unused",
		idempotency: true,
	});
	const migration = (name: string) =>
		readFileSync(
			new URL(`../database/migrations/${name}`, import.meta.url),
			"utf8",
		);
	try {
		await client.exec(migration("0001_business_requests.sql"));
		const key = crypto.randomUUID();
		const input = { id: crypto.randomUUID(), quantity: 5 };
		const value = { stock: 10 };
		for (const operation of ["order", "restock"])
			await client.query(
				"INSERT INTO business_requests (operation, request_key, payload, result) VALUES ($1, $2, $3, $4)",
				[
					operation,
					key,
					JSON.stringify(input),
					JSON.stringify({ kind: operation, value }),
				],
			);
		await client.exec(migration("0002_framework_idempotency.sql"));
		bindResource(databaseResourceKey("MigrationTest"), drizzle(client));
		const body = vi.fn(async () => ({ ok: true, value: { stock: 15 } }));
		for (const operation of ["shop.placeOrder", "shop.restock"]) {
			expect(
				await db.unitOfWork({ idempotency: { operation, key, input } }, body),
			).toEqual({ ok: true, value });
		}
		expect(body).not.toHaveBeenCalled();
	} finally {
		resetResources();
		await client.close();
	}
});
