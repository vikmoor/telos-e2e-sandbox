import { contract, useTestDatabase } from "telos/testing";
import { expect, it } from "vitest";
import { fakeProductRepository } from "./products.repository.fake.ts";
import { productRepository } from "./products.repository.ts";

const productContract = contract<
	typeof productRepository | ReturnType<typeof fakeProductRepository>
>((repo) => {
	it("rejects a duplicate sku as an outcome", async () => {
		expect(
			(await repo().insert({ sku: "a", name: "A", priceCents: 100 })).ok,
		).toBe(true);
		expect(
			await repo().insert({ sku: "a", name: "B", priceCents: 100 }),
		).toMatchObject({
			ok: false,
			kind: "skuTaken",
		});
	});

	it("adjusts stock and refuses to go negative", async () => {
		const created = await repo().insert({
			sku: "a",
			name: "A",
			priceCents: 100,
			stock: 2,
		});
		if (!created.ok) throw new Error("setup");
		const down = await repo().adjustStock(created.value.id, -2);
		expect(down).toMatchObject({ ok: true, value: { stock: 0 } });
		expect(await repo().adjustStock(created.value.id, -1)).toMatchObject({
			ok: false,
			kind: "insufficientStock",
		});
		expect((await repo().find(created.value.id))?.stock).toBe(0);
	});

	it("reports an unknown product as null, not a failure", async () => {
		expect(
			await repo().adjustStock("00000000-0000-0000-0000-000000000000", 1),
		).toEqual({ ok: true, value: null });
	});

	it("finds by sku", async () => {
		await repo().insert({ sku: "b", name: "B", priceCents: 1 });
		expect((await repo().bySku("b"))?.name).toBe("B");
		expect(await repo().bySku("zzz")).toBeNull();
	});
});

useTestDatabase("Shop");
productContract.verify("drizzle", { create: () => productRepository });
productContract.verify("fake", { create: fakeProductRepository });
