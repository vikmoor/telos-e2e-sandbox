import { fail, type Outcome, ok } from "telos/support";

export interface Product {
	readonly id: string;
	readonly sku: string;
	readonly name: string;
	readonly priceCents: number;
	readonly stock: number;
}

export function validatePrice(
	priceCents: number,
): Outcome<number, "invalidPrice"> {
	return Number.isInteger(priceCents) && priceCents >= 0
		? ok(priceCents)
		: fail(
				"invalidPrice",
				"Price must be a non-negative whole number of cents",
			);
}

export function validateQuantity(
	quantity: number,
): Outcome<number, "invalidQuantity"> {
	return Number.isInteger(quantity) && quantity > 0
		? ok(quantity)
		: fail("invalidQuantity", "Quantity must be a positive whole number");
}
