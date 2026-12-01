import type { BucketBody, BucketPutOptions } from "../../bucket/index.ts";

export type BucketBinding =
	| { readonly kind: "local"; readonly directory: string }
	| { readonly kind: "s3"; readonly bucket: string; readonly region: string };

export type CacheBinding =
	| { readonly kind: "local"; readonly directory: string }
	| { readonly kind: "upstash"; readonly url: string; readonly token: string };

export function pageLimit(limit = 1000): number {
	if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
		throw new RangeError(
			"Bucket list limit must be an integer from 1 to 1000.",
		);
	}
	return limit;
}

export function validateTtl(ttlSeconds: number): void {
	if (
		!Number.isSafeInteger(ttlSeconds) ||
		ttlSeconds <= 0 ||
		ttlSeconds > Math.floor(Number.MAX_SAFE_INTEGER / 1000)
	)
		throw new RangeError(
			"Cache ttlSeconds must be a positive integer in seconds.",
		);
}

export function bucketContentType(
	body: BucketBody,
	options?: BucketPutOptions,
): string {
	return (
		options?.contentType ??
		((body instanceof Blob && body.type) || "application/octet-stream")
	);
}
