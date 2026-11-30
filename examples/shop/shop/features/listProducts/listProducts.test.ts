import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { product } from "~shop/testing/support.ts";

const app = useTestApp();

it("lists products by sku over HTTP", async () => {
	await product("pear", 1);
	await product("apple", 2);
	const listed = await app.json<{ products: { sku: string }[] }>(
		"GET",
		"/products",
	);
	expect(listed.status).toBe(200);
	expect(listed.body.products.map((item) => item.sku)).toEqual([
		"apple",
		"pear",
	]);
});
