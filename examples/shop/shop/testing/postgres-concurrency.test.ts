import { databaseResourceKey } from "telos/database";
import {
	type DeployedConnection,
	migrateDeployed,
	openDeployedDatabase,
} from "telos/internal/deployed";
import { truncateAll } from "telos/internal/host";
import { bindResource } from "telos/internal/runtime";
import { useTestApp } from "telos/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { schema } from "~shop/database/schema/index.ts";
import { RecordingNotifier } from "~shop/ports/notifications/notifications.recording.ts";
import { product } from "~shop/testing/support.ts";
import { shop } from "~telos/clients";

// Use only a disposable database: this suite truncates its tables between cases.
const url = process.env.TELOS_TEST_POSTGRES_URL;
describe.skipIf(!url)("PostgreSQL concurrent business requests", () => {
	const recorder = new RecordingNotifier();
	const app = useTestApp({ ports: { Notifications: recorder } });
	let connection: DeployedConnection;
	beforeAll(async () => {
		if (!url) throw new Error("PostgreSQL URL is required");
		await migrateDeployed({ url, migrations: "shop/database/migrations" });
		connection = await openDeployedDatabase(url, schema);
		bindResource(databaseResourceKey("Shop"), connection.db);
	});
	beforeEach(async () => {
		await truncateAll(connection.migrations);
		recorder.events.length = 0;
	});
	afterAll(async () => {
		await connection?.close();
	});

	it("restores inventory once under competing cancellations on separate connections", async () => {
		const apple = await product("concurrent", 10);
		const order = await shop.placeOrder({
			checkoutId: crypto.randomUUID(),
			customerEmail: "a@example.com",
			lines: [{ productId: apple.id, quantity: 4 }],
		});
		const results = await Promise.allSettled(
			Array.from({ length: 10 }, () => shop.cancelOrder({ id: order.id })),
		);
		expect(
			results.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		for (const result of results.filter(
			(result) => result.status === "rejected",
		))
			expect(result.reason).toMatchObject({ code: "alreadyCancelled" });
		expect((await shop.listProducts()).products[0]?.stock).toBe(10);
		await app.jobs.drain();
		expect(
			recorder.events.filter((event) => event.kind === "orderCancelled"),
		).toHaveLength(1);
	});

	it("serializes the same checkout key and replays the committed result", async () => {
		const apple = await product("checkout", 10);
		const input = {
			checkoutId: crypto.randomUUID(),
			customerEmail: "a@example.com",
			lines: [{ productId: apple.id, quantity: 4 }],
		};
		const orders = await Promise.all(
			Array.from({ length: 10 }, () => shop.placeOrder(input)),
		);
		expect(new Set(orders.map((order) => order.id)).size).toBe(1);
		expect((await shop.listProducts()).products[0]?.stock).toBe(6);
		await app.jobs.drain();
		expect(
			recorder.events.filter((event) => event.kind === "orderPlaced"),
		).toHaveLength(1);
	});

	it("serializes stock adjustments and rejects competing different payloads", async () => {
		const apple = await product("adjustment", 0);
		const adjustmentId = crypto.randomUUID();
		const results = await Promise.allSettled([
			shop.restock({ adjustmentId, id: apple.id, quantity: 2 }),
			shop.restock({ adjustmentId, id: apple.id, quantity: 7 }),
		]);
		const won = results.find((result) => result.status === "fulfilled");
		expect(
			results.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		expect(
			results.find((result) => result.status === "rejected"),
		).toMatchObject({ reason: { code: "idempotencyConflict" } });
		if (won?.status !== "fulfilled") throw new Error("No winner");
		expect((await shop.listProducts()).products[0]?.stock).toBe(
			won.value.stock,
		);
	});
});
