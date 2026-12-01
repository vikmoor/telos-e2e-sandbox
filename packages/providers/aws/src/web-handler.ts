import { timingSafeEqual } from "node:crypto";
import { DynamoDBClient, GetItemCommand } from "@aws-sdk/client-dynamodb";
import {
	GetObjectCommand,
	HeadBucketCommand,
	HeadObjectCommand,
	ListObjectsV2Command,
	PutObjectCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { handle } from "hono/aws-lambda";
import { deliverFile, storageFromEnvironment } from "telos/internal/files";
import {
	ensureRendition,
	renditionContentType,
} from "telos/internal/renditions";
import { tenantHost, type WebDelivery, webDelivery } from "telos/web/delivery";

export function webHandler(
	server: (request: Request) => Response | Promise<Response>,
) {
	const config = JSON.parse(process.env.TELOS_WEB_DELIVERY ?? "") as {
		delivery: WebDelivery;
		api: string;
	};
	const secret = Buffer.from(process.env.TELOS_WEB_ORIGIN_SECRET ?? "");
	if (!secret.length) throw new Error("Missing web origin secret.");
	const dynamo = new DynamoDBClient({});
	const assets = process.env.TELOS_WEB_ASSETS ?? "";
	const media = config.delivery.media?.bucket ?? "";
	const s3 = new S3Client({});
	const configuredRegion = config.delivery.media?.region;
	let mediaClient = configuredRegion
		? new S3Client({ region: configuredRegion })
		: undefined;
	async function mediaS3() {
		if (mediaClient) return mediaClient;
		// S3 returns the bucket region even when HeadBucket is denied. The
		// signer must use that region before CloudFront sends the byte request.
		let region: string | undefined;
		try {
			region = (await s3.send(new HeadBucketCommand({ Bucket: media })))
				.BucketRegion;
		} catch (error) {
			region = (error as { $response?: { headers?: Record<string, string> } })
				.$response?.headers?.["x-amz-bucket-region"];
			if (!region && ![403, 404].includes(statusOf(error) ?? 0)) throw error;
		}
		mediaClient =
			region && region !== (await s3.config.region())
				? new S3Client({ region })
				: s3;
		return mediaClient;
	}
	async function findObject(bucket: string, key: string) {
		try {
			return await (bucket === media ? await mediaS3() : s3).send(
				new HeadObjectCommand({ Bucket: bucket, Key: key }),
			);
		} catch (error) {
			if ([403, 404].includes(statusOf(error) ?? 0)) return;
			throw error;
		}
	}
	async function object(
		bucket: string,
		key: string,
		method: string,
		request?: Request,
		ifMatch?: string,
	) {
		const client = bucket === media ? await mediaS3() : s3;
		try {
			const input = { Bucket: bucket, Key: key };
			const data =
				method === "HEAD"
					? await client.send(new HeadObjectCommand(input))
					: await client.send(
							new GetObjectCommand({
								...input,
								IfMatch: ifMatch,
								Range: request?.headers.get("range") ?? undefined,
							}),
						);
			const headers = new Headers();
			if (data.ContentType) headers.set("content-type", data.ContentType);
			if (data.ContentLength !== undefined)
				headers.set("content-length", String(data.ContentLength));
			if (data.ContentEncoding)
				headers.set("content-encoding", data.ContentEncoding);
			if (data.ETag) headers.set("etag", data.ETag);
			if (data.CacheControl) headers.set("cache-control", data.CacheControl);
			const body = "Body" in data ? data.Body?.transformToWebStream() : null;
			if ("ContentRange" in data && data.ContentRange)
				headers.set("content-range", data.ContentRange);
			if (data.AcceptRanges) headers.set("accept-ranges", data.AcceptRanges);
			return new Response(body, {
				headers,
				status: data.$metadata.httpStatusCode ?? 200,
			});
		} catch (error) {
			const status = statusOf(error);
			if (status && [403, 404, 412, 416].includes(status))
				return new Response(null, { status });
			throw error;
		}
	}
	const legacyFallback = config.delivery.routes.some(
		(route) => route.origin === "media" && !route.renditions && route.fallback,
	);
	async function mediaObject(key: string, method: string, request?: Request) {
		const response = await object(media, key, method, request);
		// S3 returns 403 for missing keys to a reader without unrestricted
		// ListBucket. Only check existence for legacy variants with a fallback.
		if (
			response.status !== 403 ||
			!legacyFallback ||
			key.split("/").length !== 4
		)
			return response;
		try {
			const list = await (await mediaS3()).send(
				new ListObjectsV2Command({ Bucket: media, Prefix: key, MaxKeys: 1 }),
			);
			return list.Contents?.[0]?.Key === key
				? response
				: new Response(null, { status: 404 });
		} catch (error) {
			if (statusOf(error) === 403) return response;
			throw error;
		}
	}
	const files = config.delivery.routes.some((route) => route.origin === "files")
		? storageFromEnvironment()
		: undefined;
	const dispatch = webDelivery(config.delivery, config.api, {
		async files(route, parts, request, binding, mode) {
			const store = await files;
			if (!store) throw new Error("Missing file delivery storage.");
			return deliverFile(store, route, parts, request, binding, mode);
		},
		async binding(host) {
			const { Item } = await dynamo.send(
				new GetItemCommand({
					TableName: process.env.TELOS_WEB_TENANTS,
					Key: { host: { S: host } },
					ConsistentRead: true,
				}),
			);
			const siteId = Item?.siteId?.S;
			const orgId = Item?.orgId?.S;
			return siteId && orgId ? { siteId, orgId } : undefined;
		},
		server,
		async api(request) {
			const origin = new URL(process.env.TELOS_WEB_API ?? "");
			const url = new URL(request.url);
			origin.pathname = url.pathname;
			origin.search = url.search;
			const forwarded = new Request(origin.href, request);
			forwarded.headers.delete("host");
			return fetch(forwarded);
		},
		asset: (key, method, request) => object(assets, key, method, request),
		media: mediaObject,
		async location(origin, key, method) {
			const input = {
				Bucket: origin === "assets" ? assets : media,
				Key: key,
				ResponseCacheControl: "private, no-store",
			};
			const command =
				method === "HEAD"
					? new HeadObjectCommand(input)
					: new GetObjectCommand(input);
			return getSignedUrl(origin === "assets" ? s3 : await mediaS3(), command, {
				expiresIn: 60,
			});
		},
		rendition: (job) =>
			ensureRendition(job, {
				async version(key) {
					const data = await findObject(media, key);
					return data?.ETag
						? JSON.stringify([data.ETag, data.VersionId, data.ContentType])
						: undefined;
				},
				read: (key, version) =>
					object(media, key, "GET", undefined, JSON.parse(version)[0]),
				async write(key, bytes) {
					try {
						await (await mediaS3()).send(
							new PutObjectCommand({
								Bucket: media,
								Key: key,
								Body: bytes,
								ContentType: renditionContentType(key),
								CacheControl: "private, no-store",
								Tagging: "visibility=public",
								IfNoneMatch: "*",
							}),
						);
					} catch (error) {
						if (![409, 412].includes(statusOf(error) ?? 0)) throw error;
					}
				},
			}),
		transform: (request) => fetch(request),
	});
	return handle({
		async fetch(request: Request) {
			const actual = Buffer.from(request.headers.get("x-telos-origin") ?? "");
			if (actual.length !== secret.length || !timingSafeEqual(actual, secret))
				return new Response(null, { status: 403 });
			const url = new URL(request.url);
			try {
				url.hostname = tenantHost(request.headers.get("x-telos-host") ?? "");
			} catch {
				return new Response(null, { status: 400 });
			}
			const mode =
				request.headers.get("x-telos-object-probe") === "1"
					? "probe"
					: request.headers.get("x-telos-legacy-transform") === "1"
						? "legacy-transform"
						: "serve";
			return dispatch(new Request(url.href, request), mode);
		},
	} as Parameters<typeof handle>[0]);
}

function statusOf(error: unknown) {
	return (error as { $metadata?: { httpStatusCode?: number } }).$metadata
		?.httpStatusCode;
}
