import { expect, it } from "vitest";
import { validName, validSecretName } from "./names.ts";

it("accepts kebab-case app and stage names", () => {
	expect(validName("shop").ok).toBe(true);
	expect(validName("prod-eu").ok).toBe(true);
	expect(validName("Shop").ok).toBe(false);
	expect(validName("").ok).toBe(false);
});

it("accepts PascalCase secret names", () => {
	expect(validSecretName("NeonApiKey").ok).toBe(true);
	expect(validSecretName("neonApiKey").ok).toBe(false);
});
