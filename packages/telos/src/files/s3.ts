import {
	DeleteObjectCommand,
	GetObjectCommand,
	HeadObjectCommand,
	ListObjectsV2Command,
	PutObjectCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { type FileStorage, privateCache } from "./storage.ts";

function statusOf(error: unknown) {
	return (error as { $metadata?: { httpStatusCode?: number } }).$metadata
		?.httpStatusCode;
}

export function s3FileStorage(bucket: string, region?: string): FileStorage {
	const client = new S3Client(region ? { region } : {});
	const regions = new Map<string, S3Client>();
	async function read(
		s3: S3Client,
		Bucket: string,
		Key: string,
		request?: Request,
	) {
		try {
			const input = { Bucket, Key };
			const result =
				request?.method === "HEAD"
					? await s3.send(new HeadObjectCommand(input))
					: await s3.send(
							new GetObjectCommand({
								...input,
								Range: request?.headers.get("range") ?? undefined,
							}),
						);
			const headers = new Headers();
			if (result.ContentType) headers.set("content-type", result.ContentType);
			if (result.ContentLength !== undefined)
				headers.set("content-length", String(result.ContentLength));
			if (result.ETag) headers.set("etag", result.ETag);
			if (result.AcceptRanges)
				headers.set("accept-ranges", result.AcceptRanges);
			if ("ContentRange" in result && result.ContentRange)
				headers.set("content-range", result.ContentRange);
			return new Response(
				"Body" in result ? result.Body?.transformToWebStream() : null,
				{ status: result.$metadata.httpStatusCode ?? 200, headers },
			);
		} catch (error) {
			const status = statusOf(error);
			if (status === 404 || status === 416)
				return new Response(null, { status });
			throw error;
		}
	}
	return {
		async metadata(Key) {
			try {
				const result = await client.send(
					new HeadObjectCommand({ Bucket: bucket, Key }),
				);
				if (result.ETag && result.ContentLength !== undefined)
					return {
						version: result.ETag,
						size: result.ContentLength,
						contentType: result.ContentType ?? "",
					};
			} catch (error) {
				if (statusOf(error) !== 404) throw error;
			}
		},
		read: (key, request) => read(client, bucket, key, request),
		async put(Key, bytes, ContentType, ifMatch) {
			try {
				await client.send(
					new PutObjectCommand({
						Bucket: bucket,
						Key,
						Body: bytes,
						ContentType,
						CacheControl: privateCache,
						...(ContentType === "application/pdf" && Key.startsWith("files/")
							? { ContentDisposition: "attachment" }
							: {}),
						...(ifMatch === "*" ? { IfNoneMatch: "*" } : { IfMatch: ifMatch }),
					}),
				);
				return true;
			} catch (error) {
				if ([409, 412].includes(statusOf(error) ?? 0)) return false;
				throw error;
			}
		},
		async remove(Key) {
			await client.send(new DeleteObjectCommand({ Bucket: bucket, Key }));
		},
		async *list(Prefix) {
			let ContinuationToken: string | undefined;
			do {
				const page = await client.send(
					new ListObjectsV2Command({
						Bucket: bucket,
						Prefix,
						ContinuationToken,
					}),
				);
				for (const object of page.Contents ?? [])
					if (object.Key) yield object.Key;
				ContinuationToken = page.NextContinuationToken;
			} while (ContinuationToken);
		},
		async signUpload(Key, type, limit, expiresIn) {
			const { url, fields } = await createPresignedPost(client, {
				Bucket: bucket,
				Key,
				Expires: expiresIn,
				Fields: { "Content-Type": type },
				Conditions: [["content-length-range", 1, limit]],
			});
			return { method: "POST", url, fields };
		},
		signRead(key, method, expiresIn) {
			const input = { Bucket: bucket, Key: key };
			return getSignedUrl(
				client,
				method === "HEAD"
					? new HeadObjectCommand(input)
					: new GetObjectCommand(input),
				{ expiresIn },
			);
		},
		legacy(Bucket, region, key) {
			if (!region) return read(client, Bucket, key);
			let s3 = regions.get(region);
			if (!s3) {
				s3 = new S3Client({ region });
				regions.set(region, s3);
			}
			return read(s3, Bucket, key);
		},
	};
}
