import * as z from "zod";

/** Wire-level shape and format rules; business rules stay in the domain. */
export const placeOrderInput = z.object({
	checkoutId: z.uuid(),
	customerEmail: z.email().max(254),
	lines: z.array(z.object({ productId: z.uuid(), quantity: z.number() })),
});
