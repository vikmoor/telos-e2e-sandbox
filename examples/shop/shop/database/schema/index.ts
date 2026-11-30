import {
	orderLines,
	orderLinesRelations,
	orders,
	ordersRelations,
} from "./orders.ts";
import { products } from "./products.ts";

export { orderLines, orderLinesRelations, orders, ordersRelations, products };

/** Everything Drizzle needs for the relational query API. */
export const schema = {
	products,
	orders,
	orderLines,
	ordersRelations,
	orderLinesRelations,
};
