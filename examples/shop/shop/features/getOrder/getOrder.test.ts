import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { MISSING_ID, product } from "~shop/testing/support.ts";
import { shop } from "~telos/clients";

const app = useTestApp();

it("returns an order with its lines, or 404", async () => {
	const apple = await product("apple", 5, 100);
	const placed = await shop.placeOrder({
		checkoutId: crypto.randomUUID(),
		customerEmail: "a@example.com",
		lines: [{ productId: apple.id, quantity: 1 }],
	});
	const fetched = await app.json<{ id: string; lines: unknown[] }>(
		"GET",
		`/orders/${placed.id}`,
	);
	expect(fetched.status).toBe(200);
	expect(fetched.body.id).toBe(placed.id);
	expect(fetched.body.lines).toHaveLength(1);
	expect((await app.json("GET", `/orders/${MISSING_ID}`)).status).toBe(404);
});

it("rejects an id that is not a UUID with 400, for reads and cancellation", async () => {
	expect((await app.json("GET", "/orders/not-an-id")).status).toBe(400);
	expect((await app.json("POST", "/orders/not-an-id/cancel")).status).toBe(400);
});
