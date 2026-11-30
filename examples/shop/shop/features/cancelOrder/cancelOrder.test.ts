import { useTestApp } from "telos/testing";
import { beforeEach, expect, it, vi } from "vitest";
import { productRepository } from "~shop/database/repositories/products.repository.ts";
import { RecordingNotifier } from "~shop/ports/notifications/notifications.recording.ts";
import { MISSING_ID, product } from "~shop/testing/support.ts";
import { shop } from "~telos/clients";

const recorder = new RecordingNotifier();
const app = useTestApp({ ports: { Notifications: recorder } });
beforeEach(() => {
	recorder.events.length = 0;
});

it("returns stock once, notifies, and refuses a second cancellation", async () => {
	const apple = await product("apple", 5);
	const order = await shop.placeOrder({
		checkoutId: crypto.randomUUID(),
		customerEmail: "a@example.com",
		lines: [{ productId: apple.id, quantity: 4 }],
	});
	const cancelled = await shop.cancelOrder({ id: order.id });
	expect(cancelled.status).toBe("cancelled");
	expect((await shop.listProducts()).products[0]?.stock).toBe(5);
	await expect(shop.cancelOrder({ id: order.id })).rejects.toMatchObject({
		code: "alreadyCancelled",
	});
	expect((await shop.listProducts()).products[0]?.stock).toBe(5);
	await app.jobs.drain();
	expect(recorder.events.map((event) => event.kind)).toEqual([
		"orderPlaced",
		"orderCancelled",
	]);
});

it("returns 404 for an unknown order", async () => {
	expect((await app.json("POST", `/orders/${MISSING_ID}/cancel`)).status).toBe(
		404,
	);
});

it("claims concurrent cancellations once and restores stock once", async () => {
	const apple = await product("concurrent-cancel", 5);
	const order = await shop.placeOrder({
		checkoutId: crypto.randomUUID(),
		customerEmail: "a@example.com",
		lines: [{ productId: apple.id, quantity: 4 }],
	});
	const results = await Promise.allSettled([
		shop.cancelOrder({ id: order.id }),
		shop.cancelOrder({ id: order.id }),
	]);
	expect(
		results.filter((result) => result.status === "fulfilled"),
	).toHaveLength(1);
	expect(results.find((result) => result.status === "rejected")).toMatchObject({
		reason: { code: "alreadyCancelled" },
	});
	expect((await shop.listProducts()).products[0]?.stock).toBe(5);
	await app.jobs.drain();
	expect(
		recorder.events.filter((event) => event.kind === "orderCancelled"),
	).toHaveLength(1);
});

it("rolls back the cancellation claim and restored lines when restoration fails", async () => {
	const first = await product("rollback-first", 5);
	const second = await product("rollback-second", 5);
	const order = await shop.placeOrder({
		checkoutId: crypto.randomUUID(),
		customerEmail: "a@example.com",
		lines: [
			{ productId: first.id, quantity: 1 },
			{ productId: second.id, quantity: 1 },
		],
	});
	const original = productRepository.adjustStock;
	let calls = 0;
	const spy = vi
		.spyOn(productRepository, "adjustStock")
		.mockImplementation(async (id, delta) => {
			if (++calls === 2) throw new Error("restoration unavailable");
			return original(id, delta);
		});
	try {
		await expect(shop.cancelOrder({ id: order.id })).rejects.toThrow(
			"restoration unavailable",
		);
	} finally {
		spy.mockRestore();
	}
	expect((await shop.getOrder({ id: order.id })).status).toBe("placed");
	expect((await shop.listProducts()).products.map((p) => p.stock)).toEqual([
		4, 4,
	]);
	await app.jobs.drain();
	expect(
		recorder.events.filter((event) => event.kind === "orderCancelled"),
	).toHaveLength(0);
	await shop.cancelOrder({ id: order.id });
	expect((await shop.listProducts()).products.map((p) => p.stock)).toEqual([
		5, 5,
	]);
});
