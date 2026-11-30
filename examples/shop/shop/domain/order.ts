import { fail, type Outcome, ok } from "telos/support";

export type OrderStatus = "placed" | "cancelled";

export interface OrderLine {
	readonly productId: string;
	readonly quantity: number;
	readonly unitPriceCents: number;
}

export interface OrderSummary {
	readonly id: string;
	readonly customerEmail: string;
	readonly status: OrderStatus;
	readonly totalCents: number;
	readonly createdAt: string;
}

export interface Order extends OrderSummary {
	readonly lines: readonly OrderLine[];
}

export function orderTotal(lines: readonly OrderLine[]): number {
	return lines.reduce(
		(sum, line) => sum + line.quantity * line.unitPriceCents,
		0,
	);
}

export function validateLines<L>(
	lines: readonly L[],
): Outcome<readonly L[], "emptyOrder"> {
	return lines.length > 0
		? ok(lines)
		: fail("emptyOrder", "An order needs at least one line");
}

/** An order can be cancelled once. */
export function cancellable(order: Order): Outcome<Order, "alreadyCancelled"> {
	return order.status === "cancelled"
		? fail("alreadyCancelled", "Already cancelled")
		: ok(order);
}

export function cancelled(order: Order): Order {
	return { ...order, status: "cancelled" };
}
