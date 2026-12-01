import { Readable } from "node:stream";
import {
	DeleteObjectCommand,
	GetObjectCommand,
	HeadObjectCommand,
	ListObjectsV2Command,
	S3Client,
	S3ServiceException,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import type { BucketStore } from "../../bucket/index.ts";
import { type BucketBinding, bucketContentType, pageLimit } from "./types.ts";

function missing(error: unknown): undefined {
	if (
		error instanceof S3ServiceException &&
		(error.name === "NoSuchKey" || error.name === "NotFound")
	)
		return undefined;
	throw error;
}

export function s3Bucket(
	binding: Extract<BucketBinding, { kind: "s3" }>,
	client = new S3Client({ region: binding.region }),
): BucketStore {
	const Bucket = binding.bucket;
	return {
		async put(Key, body, options) {
			await new Upload({
				client,
				params: {
					Bucket,
					Key,
					Body:
						body instanceof Uint8Array
							? body
							: Readable.from(body instanceof Blob ? body.stream() : body, {
									objectMode: false,
								}),
					ContentType: bucketContentType(body, options),
				},
			}).done();
		},
		async get(Key) {
			const result = await client
				.send(new GetObjectCommand({ Bucket, Key }))
				.catch(missing);
			if (!result) return undefined;
			if (
				!result.Body ||
				result.ContentLength === undefined ||
				!result.LastModified
			)
				throw new Error("S3 returned an incomplete object.");
			return {
				key: Key,
				body: result.Body.transformToWebStream(),
				size: result.ContentLength,
				lastModified: result.LastModified,
				contentType: result.ContentType ?? "application/octet-stream",
			};
		},
		async head(Key) {
			const result = await client
				.send(new HeadObjectCommand({ Bucket, Key }))
				.catch(missing);
			if (!result) return undefined;
			if (result.ContentLength === undefined || !result.LastModified)
				throw new Error("S3 returned incomplete object metadata.");
			return {
				key: Key,
				size: result.ContentLength,
				lastModified: result.LastModified,
				contentType: result.ContentType ?? "application/octet-stream",
			};
		},
		async delete(Key) {
			await client.send(new DeleteObjectCommand({ Bucket, Key }));
		},
		async list({ prefix, cursor, limit } = {}) {
			const result = await client.send(
				new ListObjectsV2Command({
					Bucket,
					Prefix: prefix,
					ContinuationToken: cursor,
					MaxKeys: pageLimit(limit),
					EncodingType: "url",
				}),
			);
			return {
				objects: (result.Contents ?? []).map(({ Key, Size, LastModified }) => {
					if (Key === undefined || Size === undefined || !LastModified)
						throw new Error("S3 returned an incomplete list entry.");
					return {
						key: result.EncodingType === "url" ? decodeURIComponent(Key) : Key,
						size: Size,
						lastModified: LastModified,
					};
				}),
				...(result.NextContinuationToken === undefined
					? {}
					: { cursor: result.NextContinuationToken }),
			};
		},
	};
}
