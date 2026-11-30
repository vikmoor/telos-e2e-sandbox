import { useTestApp } from "telos/testing";
import { beforeEach, expect, it } from "vitest";
import { RecordingNotifier } from "~shop/ports/notifications/notifications.recording.ts";
import { MISSING_ID, product } from "~shop/testing/support.ts";
import { shop } from "~telos/clients";

const recorder = new RecordingNotifier();
const app = useTestApp({ ports: { Notifications: recorder } });
beforeEach(() => {
	recorder.events.length = 0;
});

it("reserves stock for every line, stamps the clock, and announces the order", async () => {
	const apple = await product("apple", 5, 100);
	const pear = await product("pear", 2, 250);
	const order = await shop.placeOrder({
		checkoutId: crypto.randomUUID(),
		customerEmail: "a@example.com",
		lines: [
			{ productId: apple.id, quantity: 2 },
			{ productId: pear.id, quantity: 1 },
		],
	});
	expect(order.totalCents).toBe(450);
	expect(order.lines).toHaveLength(2);
	expect(new Date(order.createdAt).toISOString()).toBe(app.clock.iso());
	const stocks = (await shop.listProducts()).products.map((item) => [
		item.sku,
		item.stock,
	]);
	expect(stocks).toEqual([
		["apple", 3],
		["pear", 1],
	]);
	await app.jobs.drain();
	expect(recorder.events).toEqual([
		{ kind: "orderPlaced", orderId: order.id, totalCents: 450 },
	]);
});

it("rolls back earlier decrements when a later line lacks stock", async () => {
	const apple = await product("apple", 5);
	const pear = await product("pear", 1);
	const attempt = await app.json("POST", "/orders", {
		checkoutId: crypto.randomUUID(),
		customerEmail: "a@example.com",
		lines: [
			{ productId: apple.id, quantity: 2 },
			{ productId: pear.id, quantity: 3 },
		],
	});
	expect(attempt.status).toBe(409);
	expect(attempt.body).toMatchObject({ error: { code: "insufficientStock" } });
	const stocks = (await shop.listProducts()).products.map((item) => [
		item.sku,
		item.stock,
	]);
	expect(stocks).toEqual([
		["apple", 5],
		["pear", 1],
	]);
	expect((await shop.listOrders({})).orders).toEqual([]);
	await app.jobs.drain();
	expect(recorder.events).toEqual([]);
});

it("rejects unknown products and empty orders", async () => {
	const apple = await product("apple", 5);
	await expect(
		shop.placeOrder({
			checkoutId: crypto.randomUUID(),
			customerEmail: "a@example.com",
			lines: [
				{ productId: apple.id, quantity: 1 },
				{ productId: MISSING_ID, quantity: 1 },
			],
		}),
	).rejects.toMatchObject({ code: "unknownProduct", status: 404 });
	expect((await shop.listProducts()).products[0]?.stock).toBe(5);
	await expect(
		shop.placeOrder({
			checkoutId: crypto.randomUUID(),
			customerEmail: "a@example.com",
			lines: [],
		}),
	).rejects.toMatchObject({
		code: "emptyOrder",
	});
});

it("rejects a non-positive quantity before touching stock", async () => {
	const apple = await product("apple", 5);
	const attempt = await app.json("POST", "/orders", {
		checkoutId: crypto.randomUUID(),
		customerEmail: "a@example.com",
		lines: [{ productId: apple.id, quantity: 0 }],
	});
	expect(attempt.status).toBe(422);
	expect(attempt.body).toMatchObject({ error: { code: "invalidQuantity" } });
	expect((await shop.listProducts()).products[0]?.stock).toBe(5);
});

it("rejects a malformed email and product id with 400 before any stock moves", async () => {
	const apple = await product("apple", 5);
	const badEmail = await app.json("POST", "/orders", {
		checkoutId: crypto.randomUUID(),
		customerEmail: "not-an-email",
		lines: [{ productId: apple.id, quantity: 1 }],
	});
	expect(badEmail.status).toBe(400);
	expect(badEmail.body).toMatchObject({
		error: { code: "bad_request", details: [{ path: "$.customerEmail" }] },
	});
	await expect(
		shop.placeOrder({
			checkoutId: crypto.randomUUID(),
			customerEmail: "a@example.com",
			lines: [{ productId: "not-a-uuid", quantity: 1 }],
		}),
	).rejects.toMatchObject({
		code: "bad_request",
		details: [{ path: "$.lines[0].productId" }],
	});
	expect((await shop.listProducts()).products[0]?.stock).toBe(5);
});

it("replays one checkout across concurrent and subsequent retries, and rejects changed input", async () => {
	const apple = await product("checkout-retry", 5, 100);
	const input = {
		checkoutId: crypto.randomUUID(),
		customerEmail: "a@example.com",
		lines: [{ productId: apple.id, quantity: 2 }],
	};
	const [first, duplicate] = await Promise.all([
		shop.placeOrder(input),
		shop.placeOrder(input),
	]);
	expect(duplicate).toEqual(first);
	expect((await shop.listProducts()).products[0]?.stock).toBe(3);
	expect((await shop.listOrders({})).orders).toHaveLength(1);
	await app.jobs.drain();
	expect(
		recorder.events.filter((event) => event.kind === "orderPlaced"),
	).toHaveLength(1);
	await shop.cancelOrder({ id: first.id });
	expect(await shop.placeOrder(input)).toEqual(first);
	await expect(
		shop.placeOrder({ ...input, customerEmail: "different@example.com" }),
	).rejects.toMatchObject({ code: "idempotencyConflict" });
	expect((await shop.listProducts()).products[0]?.stock).toBe(5);
});

it("rolls back the checkout claim with stock changes so the same request can succeed later", async () => {
	const apple = await product("checkout-rollback", 1, 100);
	const input = {
		checkoutId: crypto.randomUUID(),
		customerEmail: "a@example.com",
		lines: [{ productId: apple.id, quantity: 2 }],
	};
	await expect(shop.placeOrder(input)).rejects.toMatchObject({
		code: "insufficientStock",
	});
	await shop.restock({
		adjustmentId: crypto.randomUUID(),
		id: apple.id,
		quantity: 1,
	});
	const order = await shop.placeOrder(input);
	expect(order.totalCents).toBe(200);
	expect((await shop.listProducts()).products[0]?.stock).toBe(0);
	await app.jobs.drain();
	expect(
		recorder.events.filter((event) => event.kind === "orderPlaced"),
	).toHaveLength(1);
});
