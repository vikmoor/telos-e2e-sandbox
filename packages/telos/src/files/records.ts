import { randomUUID } from "node:crypto";
import { idPattern } from "./paths.ts";
import type { FileStorage } from "./storage.ts";
import type { FileContentType, FileRecord } from "./types.ts";

export type Stored = FileRecord & {
	readonly revision: string;
	readonly collection: string;
	readonly orgId: string | null;
	readonly declaredType: FileContentType;
	readonly maxBytes: number;
	readonly uploadUntil: number;
	readonly completeUntil: number;
	readonly uploadSecret?: string | undefined;
	readonly adoption?: string;
	readonly lease?:
		| { readonly token: string; readonly until: number }
		| undefined;
	readonly original?: string;
};
type Saved = { data: Stored; version: string };
export const newId = () => randomUUID().replaceAll("-", "");
const recordKey = (id: string) => `records/${id}`;
export const stagingKey = (id: string) => `pending/${id}`;
export const snapshotKey = (id: string) => `snapshots/${id}`;
export const filePrefix = (id: string) => `files/${id}/`;
export const originalKey = (id: string, attempt: string) =>
	`${filePrefix(id)}${attempt}/original`;
export async function load(
	store: FileStorage,
	id: string,
): Promise<Saved | undefined> {
	if (!idPattern.test(id)) return;
	const response = await store.read(recordKey(id));
	if (response.status === 404) return;
	const version = response.headers.get("etag");
	if (!response.ok || !version) throw new Error("Cannot read file record.");
	return { data: (await response.json()) as Stored, version };
}

export function save(
	store: FileStorage,
	data: Stored,
	version: string,
	startBefore?: number,
): Promise<boolean> {
	const bytes = Buffer.from(JSON.stringify({ ...data, revision: newId() }));
	// The deadline governs initiation. Storage atomically checks the version
	// when applying the write, so a successful takeover fences in-flight writes.
	if (startBefore !== undefined && Date.now() >= startBefore)
		return Promise.resolve(false);
	return store.put(recordKey(data.id), bytes, "application/json", version);
}

export function view(data: Stored): FileRecord {
	const details = { id: data.id, filename: data.filename };
	switch (data.status) {
		case "ready":
			return {
				...details,
				status: "ready",
				size: data.size,
				contentType: data.contentType,
				publication: data.publication,
			};
		case "rejected":
			return { ...details, status: "rejected", reason: data.reason };
		default:
			return { ...details, status: data.status };
	}
}
