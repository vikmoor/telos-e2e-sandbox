import { describe, expect, it } from "vitest";
import { localVault } from "./vault.local.ts";

describe("localVault envelope encryption", () => {
	it("encrypts and decrypts secrets bound to workspace AAD", async () => {
		const vault = localVault();
		const aad = "ws-1:shop:prod:NeonApiKey";
		const sealed = await vault.encrypt("super-secret-key", aad);
		expect(sealed.ciphertext).not.toContain("super-secret-key");
		expect(sealed.encryptedDek).toBeTruthy();
		expect(
			await vault.decrypt(sealed.ciphertext, sealed.encryptedDek, aad),
		).toBe("super-secret-key");
	});

	it("rejects decrypting ciphertext transplanted to another workspace or key", async () => {
		const vault = localVault();
		const sealed = await vault.encrypt("secret-a", "ws-1:shop:prod:ApiKey");
		await expect(
			vault.decrypt(
				sealed.ciphertext,
				sealed.encryptedDek,
				"ws-2:shop:prod:ApiKey",
			),
		).rejects.toThrow();
	});
});
