import * as z from "zod";

export const restockInput = z.object({
	adjustmentId: z.uuid(),
	id: z.uuid(),
	quantity: z.number(),
});
