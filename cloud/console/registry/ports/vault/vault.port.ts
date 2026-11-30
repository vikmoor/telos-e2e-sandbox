import { port } from "telos/port";

export type EncryptedPayload = {
	readonly ciphertext: string;
	readonly encryptedDek: string;
};

/**
 * Envelope encryption for workspace secrets and provider credentials at rest.
 * `aad` binds ciphertext to its exact `(workspaceId, project, stage, name)` scope
 * so encrypted rows can never be transplanted across workspaces or keys.
 */
export interface Vault {
	encrypt(plaintext: string, aad: string): Promise<EncryptedPayload>;
	decrypt(
		ciphertext: string,
		encryptedDek: string,
		aad: string,
	): Promise<string>;
}

export const vaultPort = port<Vault>("Vault", {
	default: async () =>
		process.env.TELOS_VAULT_KMS_KEY_ID
			? (await import("./vault.kms.ts")).kmsVault(
					process.env.TELOS_VAULT_KMS_KEY_ID,
					process.env.AWS_REGION ?? "us-east-1",
				)
			: (await import("./vault.local.ts")).localVault(),
	local: async () => (await import("./vault.local.ts")).localVault(),
	test: async () => (await import("./vault.local.ts")).localVault(),
});
