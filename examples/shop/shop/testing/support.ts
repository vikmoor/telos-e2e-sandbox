import { shop } from "~telos/clients";

/** Shorthand used across feature tests. */
export const product = (sku: string, stock: number, priceCents = 500) =>
	shop.createProduct({ sku, name: sku.toUpperCase(), priceCents, stock });

export const MISSING_ID = "00000000-0000-0000-0000-000000000000";
