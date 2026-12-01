import { assertWritable } from "../internal/runtime/effects.ts";
import { createLazyHandle } from "../internal/runtime/handle.ts";

export type BucketBody = ReadableStream<Uint8Array> | Uint8Array | Blob;
export type BucketPutOptions = { readonly contentType?: string };
export type BucketObjectInfo = {
	readonly key: string;
	readonly size: number;
	readonly lastModified: Date;
};
export type BucketObject = BucketObjectInfo & {
	readonly contentType: string;
};
export type BucketListOptions = {
	readonly prefix?: string;
	readonly limit?: number;
	readonly cursor?: string;
};
export type BucketPage = {
	readonly objects: readonly BucketObjectInfo[];
	readonly cursor?: string;
};

export interface BucketStore {
	/** Store an object, replacing any object at the same key. */
	put(key: string, body: BucketBody, options?: BucketPutOptions): Promise<void>;
	get(
		key: string,
	): Promise<
		(BucketObject & { readonly body: ReadableStream<Uint8Array> }) | undefined
	>;
	/** Read metadata without opening the body. A missing object returns undefined. */
	head(key: string): Promise<BucketObject | undefined>;
	delete(key: string): Promise<void>;
	/** Read up to 1,000 objects. Pass the returned cursor to continue with the same prefix. */
	list(options?: BucketListOptions): Promise<BucketPage>;
}

export type Bucket<Name extends string = string> = BucketStore & {
	readonly kind: "bucket";
	readonly name: Name;
};

export function bucketResourceKey(name: string): string {
	return `bucket:${name}`;
}

/** Keys are nonempty UTF-8 strings of at most 1,024 bytes. */
function validateKey(key: unknown): void {
	if (
		typeof key !== "string" ||
		!key ||
		/[\uD800-\uDFFF]/u.test(key) ||
		new TextEncoder().encode(key).length > 1024
	)
		throw new RangeError(
			"Bucket key must be a nonempty string of at most 1,024 UTF-8 bytes.",
		);
}

/** Declare a private object store and register it in the owning module's buckets. */
export function bucket<const Name extends string>(name: Name): Bucket<Name> {
	if (!/^[A-Z][A-Za-z0-9]*$/u.test(name))
		throw new Error(
			`Bucket name "${name}" must be PascalCase (e.g. "Uploads").`,
		);
	return createLazyHandle<BucketStore, Pick<Bucket<Name>, "kind" | "name">>(
		bucketResourceKey(name),
		{ kind: "bucket", name },
		undefined,
		(method) => {
			if (method === "put" || method === "delete")
				assertWritable(`call bucket.${method}()`);
		},
		(method, args, invoke) => {
			if (method !== "list") validateKey(args[0]);
			return invoke();
		},
	);
}
