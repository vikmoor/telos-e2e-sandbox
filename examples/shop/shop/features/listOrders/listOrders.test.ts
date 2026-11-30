import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { product } from "~shop/testing/support.ts";
import { shop } from "~telos/clients";

const app = useTestApp();

it("lists newest first and filters by status", async () => {
	const apple = await product("apple", 5, 100);
	const first = await shop.placeOrder({
		checkoutId: crypto.randomUUID(),
		customerEmail: "a@example.com",
		lines: [{ productId: apple.id, quantity: 1 }],
	});
	app.clock.advance("1h");
	const second = await shop.placeOrder({
		checkoutId: crypto.randomUUID(),
		customerEmail: "b@example.com",
		lines: [{ productId: apple.id, quantity: 1 }],
	});
	await shop.cancelOrder({ id: first.id });

	const placed = await app.json<{ orders: { id: string }[] }>(
		"GET",
		"/orders?status=placed",
	);
	expect(placed.body.orders.map((order) => order.id)).toEqual([second.id]);
	const all = await app.json<{ orders: { id: string }[] }>("GET", "/orders");
	expect(all.body.orders.map((order) => order.id)).toEqual([
		second.id,
		first.id,
	]);
});
