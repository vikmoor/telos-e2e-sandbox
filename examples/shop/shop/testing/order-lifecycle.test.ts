import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { product } from "~shop/testing/support.ts";
import { reports, shop } from "~telos/clients";

const app = useTestApp();

/** A flow across several use cases and both modules; no single feature owns it. */
it("takes an order from catalog to report and back out through cancellation", async () => {
	const apple = await product("apple", 3, 100);
	await shop.restock({
		adjustmentId: crypto.randomUUID(),
		id: apple.id,
		quantity: 2,
	});

	const order = await shop.placeOrder({
		checkoutId: crypto.randomUUID(),
		customerEmail: "a@example.com",
		lines: [{ productId: apple.id, quantity: 5 }],
	});
	expect((await shop.listProducts()).products[0]?.stock).toBe(0);
	await expect(
		shop.placeOrder({
			checkoutId: crypto.randomUUID(),
			customerEmail: "b@example.com",
			lines: [{ productId: apple.id, quantity: 1 }],
		}),
	).rejects.toMatchObject({ code: "insufficientStock" });
	expect(await reports.salesSummary()).toEqual({
		placedOrders: 1,
		cancelledOrders: 0,
		revenueCents: 500,
	});

	app.clock.advance("1d");
	await shop.cancelOrder({ id: order.id });
	expect((await shop.listProducts()).products[0]?.stock).toBe(5);
	expect(await reports.salesSummary()).toEqual({
		placedOrders: 0,
		cancelledOrders: 1,
		revenueCents: 0,
	});
	expect((await shop.getOrder({ id: order.id })).status).toBe("cancelled");
});
