import { productRepository } from "./products.repository.ts";

/**
 * In-memory Products for unit tests. The contract test in
 * products.repository.test.ts keeps it honest against the real one.
 */
export function fakeProductRepository() {
	let next = 1;
	return productRepository.fake({
		defaults: (values) => ({
			id: values.id ?? `p${next++}`,
			sku: values.sku,
			name: values.name,
			priceCents: values.priceCents,
			stock: values.stock ?? 0,
		}),
		methods: (store) => ({
			bySku: async (sku: string) =>
				store.entities().find((product) => product.sku === sku) ?? null,
			adjustStock: async (id: string, delta: number) => {
				const row = store.rows.get(id);
				if (!row) return { ok: true as const, value: null };
				if (row.stock + delta < 0)
					return { ok: false as const, kind: "insufficientStock" as const };
				const updated = { ...row, stock: row.stock + delta };
				store.rows.set(id, updated);
				return { ok: true as const, value: { ...updated } };
			},
		}),
	});
}
