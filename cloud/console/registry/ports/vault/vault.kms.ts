import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
	DecryptCommand,
	GenerateDataKeyCommand,
	KMSClient,
} from "@aws-sdk/client-kms";
import type { EncryptedPayload, Vault } from "./vault.port.ts";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;

type CachedKey = {
	readonly plaintext: Buffer;
	readonly encryptedDek: string;
	readonly expiresAt: number;
};

const CACHE_TTL_MS = 5 * 60_000;

function workspaceFromAad(aad: string): string {
	const index = aad.indexOf(":");
	return index === -1 ? aad : aad.slice(0, index);
}

/**
 * Production AWS KMS envelope encryption.
 * Caches one KMS data key per workspace for 5 minutes to keep secret reads
 * sub-millisecond while binding every KMS operation to `EncryptionContext.workspaceId`
 * and every AES-256-GCM payload to its full `aad`.
 */
export function kmsVault(keyId: string, region: string): Vault {
	const kms = new KMSClient({ region });
	const generateCache = new Map<string, CachedKey>();
	const decryptCache = new Map<
		string,
		{ readonly plaintext: Buffer; readonly expiresAt: number }
	>();

	async function dataKeyFor(workspaceId: string): Promise<CachedKey> {
		const cached = generateCache.get(workspaceId);
		if (cached && cached.expiresAt > Date.now()) return cached;
		const generated = await kms.send(
			new GenerateDataKeyCommand({
				KeyId: keyId,
				KeySpec: "AES_256",
				EncryptionContext: { workspaceId },
			}),
		);
		if (!generated.Plaintext || !generated.CiphertextBlob)
			throw new Error("KMS GenerateDataKey returned no key material");
		const entry: CachedKey = {
			plaintext: Buffer.from(generated.Plaintext),
			encryptedDek: Buffer.from(generated.CiphertextBlob).toString("base64"),
			expiresAt: Date.now() + CACHE_TTL_MS,
		};
		generateCache.set(workspaceId, entry);
		decryptCache.set(`${workspaceId}:${entry.encryptedDek}`, {
			plaintext: entry.plaintext,
			expiresAt: entry.expiresAt,
		});
		return entry;
	}

	async function decryptDataKey(
		workspaceId: string,
		encryptedDek: string,
	): Promise<Buffer> {
		const cacheKey = `${workspaceId}:${encryptedDek}`;
		const cached = decryptCache.get(cacheKey);
		if (cached && cached.expiresAt > Date.now()) return cached.plaintext;
		const result = await kms.send(
			new DecryptCommand({
				CiphertextBlob: Buffer.from(encryptedDek, "base64"),
				EncryptionContext: { workspaceId },
			}),
		);
		if (!result.Plaintext)
			throw new Error("KMS Decrypt returned no key material");
		const plaintext = Buffer.from(result.Plaintext);
		decryptCache.set(cacheKey, {
			plaintext,
			expiresAt: Date.now() + CACHE_TTL_MS,
		});
		return plaintext;
	}

	return {
		async encrypt(plaintext, aad): Promise<EncryptedPayload> {
			const workspaceId = workspaceFromAad(aad);
			const key = await dataKeyFor(workspaceId);
			const iv = randomBytes(IV_BYTES);
			const cipher = createCipheriv(ALGORITHM, key.plaintext, iv);
			cipher.setAAD(Buffer.from(aad, "utf8"));
			const encrypted = Buffer.concat([
				cipher.update(plaintext, "utf8"),
				cipher.final(),
			]);
			const tag = cipher.getAuthTag();
			return {
				ciphertext: Buffer.concat([iv, tag, encrypted]).toString("base64"),
				encryptedDek: key.encryptedDek,
			};
		},
		async decrypt(ciphertext, encryptedDek, aad): Promise<string> {
			const workspaceId = workspaceFromAad(aad);
			const dek = await decryptDataKey(workspaceId, encryptedDek);
			const data = Buffer.from(ciphertext, "base64");
			if (data.length < IV_BYTES + 16)
				throw new Error("Vault ciphertext is truncated");
			const iv = data.subarray(0, IV_BYTES);
			const tag = data.subarray(IV_BYTES, IV_BYTES + 16);
			const body = data.subarray(IV_BYTES + 16);
			const decipher = createDecipheriv(ALGORITHM, dek, iv);
			decipher.setAAD(Buffer.from(aad, "utf8"));
			decipher.setAuthTag(tag);
			return Buffer.concat([decipher.update(body), decipher.final()]).toString(
				"utf8",
			);
		},
	};
}
