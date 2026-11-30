import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { product } from "~shop/testing/support.ts";

const app = useTestApp();

it("creates a product over HTTP", async () => {
	const created = await app.json<{ sku: string; stock: number }>(
		"POST",
		"/products",
		{
			sku: "apple",
			name: "Apple",
			priceCents: 100,
		},
	);
	expect(created.status).toBe(200);
	expect(created.body).toMatchObject({ sku: "apple", stock: 0 });
});

it("rejects a duplicate sku with 409", async () => {
	await product("apple", 1);
	const dup = await app.json("POST", "/products", {
		sku: "apple",
		name: "Again",
		priceCents: 1,
	});
	expect(dup.status).toBe(409);
	expect(dup.body).toMatchObject({ error: { code: "skuTaken" } });
});

it("rejects a fractional price with 422", async () => {
	const bad = await app.json("POST", "/products", {
		sku: "xx",
		name: "X",
		priceCents: 1.5,
	});
	expect(bad.status).toBe(422);
	expect(bad.body).toMatchObject({ error: { code: "invalidPrice" } });
});

it("rejects a malformed sku with 400 and trims the name", async () => {
	const bad = await app.json("POST", "/products", {
		sku: "Bad SKU!",
		name: "X",
		priceCents: 1,
	});
	expect(bad.status).toBe(400);
	expect(bad.body).toMatchObject({
		error: { code: "bad_request", details: [{ path: "$.sku" }] },
	});
	const trimmed = await app.json<{ name: string }>("POST", "/products", {
		sku: "pear",
		name: "  Pear  ",
		priceCents: 1,
	});
	expect(trimmed.body.name).toBe("Pear");
});

it("rejects fractional or negative stock with 400 instead of failing the insert", async () => {
	for (const stock of [0.5, -1]) {
		const bad = await app.json("POST", "/products", {
			sku: "plum",
			name: "Plum",
			priceCents: 1,
			stock,
		});
		expect(bad.status).toBe(400);
		expect(bad.body).toMatchObject({
			error: { code: "bad_request", details: [{ path: "$.stock" }] },
		});
	}
});
