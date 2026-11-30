import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { snapshotRepository } from "~reports/database/repositories/snapshots.repository.ts";
import { reports, shop } from "~telos/clients";

const app = useTestApp();

it("counts revenue from placed orders only", async () => {
	const apple = await shop.createProduct({
		sku: "apple",
		name: "Apple",
		priceCents: 100,
		stock: 10,
	});
	const kept = await shop.placeOrder({
		checkoutId: crypto.randomUUID(),
		customerEmail: "a@example.com",
		lines: [{ productId: apple.id, quantity: 3 }],
	});
	const dropped = await shop.placeOrder({
		checkoutId: crypto.randomUUID(),
		customerEmail: "b@example.com",
		lines: [{ productId: apple.id, quantity: 2 }],
	});
	await shop.cancelOrder({ id: dropped.id });
	expect(await reports.salesSummary()).toEqual({
		placedOrders: 1,
		cancelledOrders: 1,
		revenueCents: kept.totalCents,
	});
	const http = await app.json("GET", "/reports/sales");
	expect(http.status).toBe(200);
	expect(await snapshotRepository.latest()).toBeNull();
	const saved = await reports.recordSalesSnapshot();
	expect(saved.revenueCents).toBe(kept.totalCents);
	expect(await snapshotRepository.latest()).toEqual(saved);
});
