import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { NotFound, S3Client } from "@aws-sdk/client-s3";
import { afterEach, expect, it, vi } from "vitest";
import {
	bucketResourceKey,
	bucket as declareBucket,
} from "../../bucket/index.ts";
import { cacheResourceKey, cache as declareCache } from "../../cache/index.ts";
import { bindResource, resetResources } from "../runtime/index.ts";
import { localCache, upstashCache } from "./cache.ts";
import { localBucket } from "./local-bucket.ts";
import { s3Bucket } from "./s3.ts";

const temporary: string[] = [];
afterEach(async () => {
	resetResources();
	await Promise.all(
		temporary
			.splice(0)
			.map((path) => rm(path, { recursive: true, force: true })),
	);
});

it("streams private objects, paginates keys and survives reopening a local bucket", async () => {
	const directory = await mkdtemp(join(tmpdir(), "telos-bucket-test-"));
	temporary.push(directory);
	const bucket = declareBucket("Uploads");
	expect(bucket.kind).toBe("bucket");
	expect(bucket.name).toBe("Uploads");
	const binding = { kind: "local", directory } as const;
	bindResource(bucketResourceKey(bucket.name), localBucket(binding));

	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode("hel"));
			controller.enqueue(new TextEncoder().encode("lo"));
			controller.close();
		},
	});
	await bucket.put("../private/a", body, { contentType: "text/plain" });
	await bucket.put("../private/b", new Blob(["world"]));
	await bucket.put("elsewhere", new Uint8Array());
	expect(await readdir(directory)).toHaveLength(3);

	resetResources();
	bindResource(bucketResourceKey(bucket.name), localBucket(binding));
	const object = await bucket.get("../private/a");
	expect(object).toMatchObject({
		key: "../private/a",
		contentType: "text/plain",
		size: 5,
	});
	expect(await new Response(object?.body).text()).toBe("hello");
	expect(await bucket.head("../private/a")).toMatchObject({ size: 5 });
	const page = await bucket.list({ prefix: "../private/", limit: 1 });
	expect(page.objects.map(({ key }) => key)).toEqual(["../private/a"]);
	expect(page.cursor).toBeDefined();
	if (page.cursor === undefined) throw new Error("Expected another page");
	const next = await bucket.list({
		prefix: "../private/",
		cursor: page.cursor,
		limit: 1,
	});
	expect(next.objects.map(({ key }) => key)).toEqual(["../private/b"]);
	expect(next.cursor).toBeUndefined();

	const failed = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.error(new Error("upload interrupted"));
		},
	});
	await expect(bucket.put("../private/a", failed)).rejects.toThrow(
		"upload interrupted",
	);
	expect(await bucket.head("../private/a")).toMatchObject({ size: 5 });
	await bucket.delete("../private/a");
	await bucket.delete("../private/a");
	expect(await bucket.get("../private/a")).toBeUndefined();
	expect(await bucket.head("../private/a")).toBeUndefined();
});

it("shares a local cache within a stage and honors expiry, overwrites and deletes", async () => {
	let time = 0;
	const first = localCache(() => time, "test-stage/Catalog");
	const otherRuntime = localCache(() => time, "test-stage/Catalog");
	const otherStage = localCache(() => time, "other-stage/Catalog");
	const cache = declareCache("Catalog");
	bindResource(cacheResourceKey(cache.name), first);
	await cache.set("key", "", { ttlSeconds: 1 });
	expect(await otherRuntime.get("key")).toBe("");
	expect(await otherStage.get("key")).toBeUndefined();
	time = 999;
	await otherRuntime.set("key", "updated", { ttlSeconds: 1 });
	time = 1000;
	expect(await cache.get("key")).toBe("updated");
	time = 1999;
	expect(await otherRuntime.get("key")).toBeUndefined();
	await otherRuntime.set("key", "value", { ttlSeconds: 1 });
	await cache.delete("key");
	expect(await otherRuntime.get("key")).toBeUndefined();
	for (const ttlSeconds of [0, -1, 0.5, Infinity, NaN])
		await expect(cache.set("key", "value", { ttlSeconds })).rejects.toThrow(
			"positive integer",
		);
});

it("round-trips Upstash cache strings and propagates backend failures", async () => {
	const value = "🌱\n/% [123]";
	const request = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json({ result: "OK" }))
		.mockResolvedValueOnce(
			Response.json({ result: Buffer.from(value).toString("base64") }),
		)
		.mockResolvedValueOnce(Response.json({ result: 1 }))
		.mockResolvedValueOnce(Response.json({ result: null }))
		.mockResolvedValueOnce(Response.json({ error: "denied" }))
		.mockResolvedValueOnce(Response.json({}, { status: 503 }));
	const url = "https://cache.example";
	const cache = upstashCache(
		{ kind: "upstash", url, token: "mock-token" },
		request,
	);
	await cache.set("a/b", value, { ttlSeconds: 42 });
	expect(await cache.get("a/b")).toBe(value);
	await cache.delete("a/b");
	expect(await cache.get("a/b")).toBeUndefined();
	expect(
		request.mock.calls.map(([, init]) => JSON.parse(String(init?.body))),
	).toEqual([
		["SET", "a/b", value, "EX", 42],
		["GET", "a/b"],
		["DEL", "a/b"],
		["GET", "a/b"],
	]);
	expect(request).toHaveBeenCalledWith(
		url,
		expect.objectContaining({
			method: "POST",
			headers: expect.objectContaining({ authorization: "Bearer mock-token" }),
		}),
	);
	await expect(cache.get("a/b")).rejects.toThrow(
		"Upstash cache command failed",
	);
	await expect(cache.get("a/b")).rejects.toThrow("HTTP 503");
});

it("maps S3 streams, missing objects, and continuation tokens", async () => {
	const date = new Date();
	const send = vi
		.fn()
		.mockResolvedValueOnce({
			ContentLength: 3,
			LastModified: date,
			Body: {
				transformToWebStream: () =>
					Readable.toWeb(Readable.from([Buffer.from("abc")])),
			},
		})
		.mockRejectedValueOnce(
			new NotFound({ $metadata: { httpStatusCode: 404 }, message: "missing" }),
		)
		.mockResolvedValueOnce({
			Contents: [{ Key: "prefix/a", Size: 3, LastModified: date }],
			NextContinuationToken: "next",
		})
		.mockResolvedValueOnce({});
	const client = new S3Client({ region: "us-east-1" });
	vi.spyOn(client, "send").mockImplementation(send);
	const bucket = s3Bucket(
		{ kind: "s3", region: "us-east-1", bucket: "private" },
		client,
	);
	const object = await bucket.get("prefix/a");
	expect(await new Response(object?.body).text()).toBe("abc");
	expect(await bucket.head("missing")).toBeUndefined();
	expect(
		await bucket.list({ prefix: "prefix/", cursor: "first", limit: 1 }),
	).toEqual({
		objects: [{ key: "prefix/a", size: 3, lastModified: date }],
		cursor: "next",
	});
	await bucket.delete("prefix/a");
	expect(send.mock.calls.map(([command]) => command.input)).toMatchObject([
		{ Bucket: "private", Key: "prefix/a" },
		{ Bucket: "private", Key: "missing" },
		{
			Bucket: "private",
			Prefix: "prefix/",
			ContinuationToken: "first",
			MaxKeys: 1,
		},
		{ Bucket: "private", Key: "prefix/a" },
	]);
});

it("uploads an unknown-length stream to S3 with bounded multipart writes", async () => {
	const client = new S3Client({ region: "us-east-1" });
	const send = vi
		.fn()
		.mockResolvedValueOnce({ UploadId: "upload" })
		.mockResolvedValueOnce({ ETag: "part1" })
		.mockResolvedValueOnce({ ETag: "part2" })
		.mockResolvedValueOnce({});
	vi.spyOn(client, "send").mockImplementation(send);
	const bucket = s3Bucket(
		{ kind: "s3", region: "us-east-1", bucket: "private" },
		client,
	);
	const partSize = 5 * 1024 * 1024;
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new Uint8Array(partSize));
			controller.enqueue(new Uint8Array([42]));
			controller.close();
		},
	});
	await bucket.put("large", body, { contentType: "application/test" });
	const commands = send.mock.calls.map(([command]) => command);
	expect(commands.map((command) => command.constructor.name)).toEqual([
		"CreateMultipartUploadCommand",
		"UploadPartCommand",
		"UploadPartCommand",
		"CompleteMultipartUploadCommand",
	]);
	expect(commands[0].input).toMatchObject({
		Bucket: "private",
		Key: "large",
		ContentType: "application/test",
	});
	expect(
		commands.slice(1, 3).map((command) => command.input.Body.length),
	).toEqual([partSize, 1]);
});
