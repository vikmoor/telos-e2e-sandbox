import {
	createCipheriv,
	createDecipheriv,
	createHash,
	randomBytes,
} from "node:crypto";
import { consoleSessionKey } from "~registry/access/secrets.ts";
import type { EncryptedPayload, Vault } from "./vault.port.ts";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const DEK_BYTES = 32;

function masterKey(): Buffer {
	let secret = "telos-local-dev-vault-key";
	try {
		secret = consoleSessionKey();
	} catch {
		// Unset in unit tests that test the vault port in isolation.
	}
	return createHash("sha256").update(`telos-vault-v1:${secret}`).digest();
}

function seal(key: Buffer, plaintext: Buffer, aad?: string): string {
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv(ALGORITHM, key, iv);
	if (aad) cipher.setAAD(Buffer.from(aad, "utf8"));
	const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
	const tag = cipher.getAuthTag();
	return Buffer.concat([iv, tag, encrypted]).toString("base64");
}

function unseal(key: Buffer, encoded: string, aad?: string): Buffer {
	const data = Buffer.from(encoded, "base64");
	if (data.length < IV_BYTES + 16)
		throw new Error("Vault ciphertext is truncated");
	const iv = data.subarray(0, IV_BYTES);
	const tag = data.subarray(IV_BYTES, IV_BYTES + 16);
	const ciphertext = data.subarray(IV_BYTES + 16);
	const decipher = createDecipheriv(ALGORITHM, key, iv);
	if (aad) decipher.setAAD(Buffer.from(aad, "utf8"));
	decipher.setAuthTag(tag);
	return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/** Local/test envelope encryption using AES-256-GCM with per-value DEKs wrapped by a local KEK. */
export function localVault(): Vault {
	return {
		async encrypt(plaintext, aad): Promise<EncryptedPayload> {
			const kek = masterKey();
			const dek = randomBytes(DEK_BYTES);
			const encryptedDek = seal(kek, dek, `dek:${aad}`);
			const ciphertext = seal(dek, Buffer.from(plaintext, "utf8"), aad);
			return { ciphertext, encryptedDek };
		},
		async decrypt(ciphertext, encryptedDek, aad): Promise<string> {
			const kek = masterKey();
			const dek = unseal(kek, encryptedDek, `dek:${aad}`);
			return unseal(dek, ciphertext, aad).toString("utf8");
		},
	};
}
