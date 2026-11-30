import * as z from "zod";

export const createProductInput = z.object({
	sku: z
		.string()
		.regex(
			/^[a-z0-9-]{2,32}$/u,
			"sku must be 2-32 lowercase letters, digits, or dashes",
		),
	name: z.string().trim().min(1).max(120),
	priceCents: z.number(),
	stock: z.number().int().min(0).optional(),
});
