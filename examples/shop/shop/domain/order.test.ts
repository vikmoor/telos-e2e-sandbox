import { describe, expect, it } from "vitest";
import {
	cancellable,
	cancelled,
	type Order,
	orderTotal,
	validateLines,
} from "./order.ts";

const order: Order = {
	id: "o1",
	customerEmail: "a@example.com",
	status: "placed",
	totalCents: 300,
	createdAt: "2026-01-01T00:00:00.000Z",
	lines: [
		{ productId: "p1", quantity: 2, unitPriceCents: 100 },
		{ productId: "p2", quantity: 1, unitPriceCents: 100 },
	],
};

describe("order", () => {
	it("totals lines", () => {
		expect(orderTotal(order.lines)).toBe(300);
		expect(orderTotal([])).toBe(0);
	});
	it("requires at least one line", () => {
		expect(validateLines([])).toMatchObject({ ok: false, kind: "emptyOrder" });
		expect(validateLines([1])).toEqual({ ok: true, value: [1] });
	});
	it("can be cancelled once", () => {
		expect(cancellable(order)).toEqual({ ok: true, value: order });
		const done = cancelled(order);
		expect(done.status).toBe("cancelled");
		expect(cancellable(done)).toMatchObject({
			ok: false,
			kind: "alreadyCancelled",
		});
	});
});
