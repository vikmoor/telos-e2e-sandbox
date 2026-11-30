import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { MISSING_ID, product } from "~shop/testing/support.ts";
import { shop } from "~telos/clients";

const app = useTestApp();

it("adds to stock over HTTP and rejects bad quantities", async () => {
	const apple = await product("apple", 1);
	const restocked = await app.json<{ stock: number }>(
		"POST",
		`/products/${apple.id}/restock`,
		{ adjustmentId: crypto.randomUUID(), quantity: 4 },
	);
	expect(restocked.status).toBe(200);
	expect(restocked.body.stock).toBe(5);
	expect(
		(
			await app.json("POST", `/products/${apple.id}/restock`, {
				adjustmentId: crypto.randomUUID(),
				quantity: 0,
			})
		).status,
	).toBe(422);
	expect(
		(
			await app.json("POST", `/products/${MISSING_ID}/restock`, {
				adjustmentId: crypto.randomUUID(),
				quantity: 1,
			})
		).status,
	).toBe(404);
});

it("queues a restock, deduplicates submissions, and executes it explicitly", async () => {
	const apple = await product("queued-apple", 1);
	const input = {
		adjustmentId: crypto.randomUUID(),
		id: apple.id,
		quantity: 4,
	};
	const receipt = await shop.restock.enqueue(input, { key: "shipment-42" });
	expect(await shop.restock.enqueue(input, { key: "shipment-42" })).toEqual(
		receipt,
	);
	expect((await shop.listProducts()).products[0]?.stock).toBe(1);
	await app.jobs.drain();
	expect((await shop.listProducts()).products[0]?.stock).toBe(5);
	expect(await app.jobs.inspect(receipt.id)).toMatchObject({
		status: "succeeded",
		attempts: 1,
	});
});

it("records a business rejection as terminal", async () => {
	const receipt = await shop.restock.enqueue({
		adjustmentId: crypto.randomUUID(),
		id: MISSING_ID,
		quantity: 1,
	});
	await app.jobs.drain({ includeDelayed: true });
	expect(await app.jobs.inspect(receipt.id)).toMatchObject({
		status: "failed",
		attempts: 1,
		error: { code: "productNotFound" },
	});
});

it("applies a business adjustment once across direct calls and distinct jobs", async () => {
	const apple = await product("mixed-retry", 1);
	const input = {
		adjustmentId: crypto.randomUUID(),
		id: apple.id,
		quantity: 4,
	};
	const [first, second] = await Promise.all([
		shop.restock(input),
		shop.restock(input),
	]);
	expect(second).toEqual(first);
	const jobs = await Promise.all([
		shop.restock.enqueue(input),
		shop.restock.enqueue(input),
	]);
	expect(jobs[0]?.id).not.toBe(jobs[1]?.id);
	await app.jobs.drain();
	for (const job of jobs)
		expect(await app.jobs.inspect(job.id)).toMatchObject({
			status: "succeeded",
			result: first,
		});
	expect((await shop.listProducts()).products[0]?.stock).toBe(5);
	await expect(shop.restock({ ...input, quantity: 9 })).rejects.toMatchObject({
		code: "idempotencyConflict",
	});
	expect((await shop.listProducts()).products[0]?.stock).toBe(5);
});
