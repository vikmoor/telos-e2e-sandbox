import { describe, expect, it } from "vitest";
import { validatePrice, validateQuantity } from "./product.ts";

describe("product", () => {
	it("accepts whole non-negative cents", () => {
		expect(validatePrice(0)).toEqual({ ok: true, value: 0 });
		expect(validatePrice(1.5)).toMatchObject({
			ok: false,
			kind: "invalidPrice",
		});
		expect(validatePrice(-1)).toMatchObject({
			ok: false,
			kind: "invalidPrice",
		});
	});
	it("accepts positive whole quantities", () => {
		expect(validateQuantity(3)).toEqual({ ok: true, value: 3 });
		expect(validateQuantity(0)).toMatchObject({
			ok: false,
			kind: "invalidQuantity",
		});
		expect(validateQuantity(2.5)).toMatchObject({
			ok: false,
			kind: "invalidQuantity",
		});
	});
});
