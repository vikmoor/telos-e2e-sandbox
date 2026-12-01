import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DeleteObjectCommand,
	GetObjectCommand,
	HeadObjectCommand,
	ListObjectsV2Command,
	PutObjectCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import sharp from "sharp";
import { afterEach, expect, test, vi } from "vitest";
import { imageRenditions } from "../media/index.ts";
import { webDelivery } from "../web/delivery.ts";
import { fileCollection } from "./index.ts";
import { collectionHandle, deliverFile, fileHttp } from "./runtime.ts";
import { s3FileStorage } from "./s3.ts";
import { type FileStorage, localFileStorage } from "./storage.ts";

const png = () =>
	sharp({
		create: { width: 96, height: 54, channels: 3, background: "#44708c" },
	})
		.png()
		.toBuffer();
const input = { filename: "cover.png", contentType: "image/png" } as const;
const request = (path: string, init?: RequestInit) =>
	new Request(new URL(path, "http://app.local").href, init);
const missing = async () => new Response(null, { status: 404 });

function storage() {
	const objects = new Map<
		string,
		{ bytes: Buffer; type: string; version: string }
	>();
	let revision = 0;
	const store: FileStorage = {
		async metadata(key) {
			const item = objects.get(key);
			return (
				item && {
					version: item.version,
					size: item.bytes.length,
					contentType: item.type,
				}
			);
		},
		async read(key, request) {
			const item = objects.get(key);
			return item
				? new Response(
						request?.method === "HEAD" ? null : new Uint8Array(item.bytes),
						{
							headers: {
								etag: item.version,
								"content-type": item.type,
								"content-length": String(item.bytes.length),
							},
						},
					)
				: missing();
		},
		async put(key, bytes, type, version) {
			if (
				version === "*"
					? objects.has(key)
					: version !== objects.get(key)?.version
			)
				return false;
			objects.set(key, {
				bytes: Buffer.from(bytes),
				type,
				version: String(++revision),
			});
			return true;
		},
		async remove(key) {
			objects.delete(key);
		},
		async *list(prefix) {
			for (const key of objects.keys()) if (key.startsWith(prefix)) yield key;
		},
		legacy: (_bucket, _region, key) => store.read(key),
	};
	return { store, objects };
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function mockedS3Storage() {
	const { store } = storage();
	const error = (httpStatusCode: number) =>
		Object.assign(new Error("Mock S3 request failed"), {
			$metadata: { httpStatusCode },
		});
	vi.spyOn(S3Client.prototype, "send").mockImplementation(async (command) => {
		if (command instanceof PutObjectCommand) {
			const { Key, Body, ContentType, IfMatch, IfNoneMatch } = command.input;
			if (!(Body instanceof Uint8Array) || !Key || !ContentType)
				throw new Error("Invalid file storage write.");
			if (!(await store.put(Key, Body, ContentType, IfNoneMatch ?? IfMatch)))
				throw error(412);
			return {};
		}
		if (command instanceof GetObjectCommand) {
			const response = await store.read(command.input.Key ?? "");
			if (!response.ok) throw error(response.status);
			return {
				ETag: response.headers.get("etag"),
				Body: { transformToWebStream: () => response.body },
				$metadata: { httpStatusCode: response.status },
			};
		}
		if (command instanceof HeadObjectCommand) {
			const object = await store.metadata(command.input.Key ?? "");
			if (!object) throw error(404);
			return { ETag: object.version, ContentLength: object.size };
		}
		if (command instanceof DeleteObjectCommand) {
			await store.remove(command.input.Key ?? "");
			return {};
		}
		if (command instanceof ListObjectsV2Command) {
			const Contents = [];
			for await (const Key of store.list(command.input.Prefix ?? ""))
				Contents.push({ Key });
			return { Contents };
		}
		throw new Error("Unexpected S3 command.");
	});
	return s3FileStorage("test-bucket", "us-east-1");
}

test("a cover is private, publishable to selected tenant sites, and revocable after a rendition is stored", async () => {
	const cover = fileCollection("Cover", {
		scope: "tenant",
		accept: { "image/png": { maxBytes: 4096 } },
		renditions: {
			image: imageRenditions({
				presets: { card: { width: 64, height: 36, format: "webp" } },
			}),
		},
	});
	const { store, objects } = storage();
	const editor = await collectionHandle(cover, "org-a", store);
	const other = await collectionHandle(cover, "org-b", store);
	const api = fileHttp(store, [cover]);
	const route = cover.delivery("/files/*");
	const bindings = {
		"home.example": { orgId: "org-a", siteId: "home" },
		"work.example": { orgId: "org-a", siteId: "work" },
		"other.example": { orgId: "org-b", siteId: "other" },
	};
	const serve = webDelivery(
		{ tenant: { hosts: ["*.example"] }, routes: [route] },
		"/api",
		{
			binding: async (host) => bindings[host as keyof typeof bindings],
			files: (route, parts, request, binding, mode) =>
				deliverFile(store, route, parts, request, binding, mode),
			server: missing,
			api: missing,
			asset: missing,
			media: missing,
			transform: missing,
		},
	);
	const { uploadId, uploadRequest } = await editor.beginUpload(input);
	expect(uploadRequest.method).toBe("PUT");
	expect(await editor.completeUpload(uploadId)).toMatchObject({
		status: "processing",
	});
	expect(await other.completeUpload(uploadId)).toBeUndefined();
	const body = new Uint8Array(await png());
	const upload = () =>
		api(
			request(uploadRequest.url, {
				method: "PUT",
				headers: { "content-type": "image/png" },
				body,
			}),
		);
	expect((await upload())?.status).toBe(204);
	expect((await upload())?.status).toBe(409);
	await Promise.all(
		Array.from({ length: 8 }, () => editor.completeUpload(uploadId)),
	);
	expect(await editor.completeUpload(uploadId)).toMatchObject({
		id: uploadId,
		status: "ready",
		size: body.length,
		publication: null,
	});
	expect(await other.temporaryUrl(uploadId)).toBeUndefined();
	const path = cover.renditionUrl(uploadId, "image", "card", {
		route: route.pattern,
	});
	const asset = (host: string, init?: RequestInit) =>
		serve(new Request(`http://${host}${path}`, init));
	expect((await asset("home.example")).status).toBe(404);
	const preview = await editor.temporaryUrl(uploadId, { expiresIn: 1 });
	if (!preview) throw new Error("Expected a private preview.");
	const read = await api(request(preview.url));
	if (!read) throw new Error("Expected a preview response.");
	expect(new Uint8Array(await read.arrayBuffer())).toEqual(body);
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(preview.expiresAt));
	expect((await api(request(preview.url)))?.status).toBe(404);
	vi.useRealTimers();
	await editor.publish(uploadId, { kind: "sites", siteIds: ["home"] });
	const image = await asset("home.example");
	expect(image.headers.get("content-type")).toBe("image/webp");
	expect(
		await sharp(Buffer.from(await image.arrayBuffer())).metadata(),
	).toMatchObject({ width: 64, height: 36, format: "webp" });
	expect(
		(await asset("work.example", { headers: { "x-telos-site-id": "home" } }))
			.status,
	).toBe(404);
	expect(
		(
			await asset("other.example", {
				headers: { "x-telos-org-id": "org-a", "x-telos-site-id": "home" },
			})
		).status,
	).toBe(404);
	expect(await other.publish(uploadId, { kind: "tenant" })).toBeUndefined();
	await editor.publish(uploadId, { kind: "tenant" });
	expect((await asset("work.example", { method: "HEAD" })).status).toBe(200);
	expect((await asset("other.example")).status).toBe(404);
	await editor.unpublish(uploadId);
	expect((await asset("home.example")).status).toBe(404);
	expect([...objects.keys()].some((key) => key.endsWith(".webp"))).toBe(true);
	expect(await editor.delete(uploadId)).toMatchObject({ status: "deleted" });
	await editor.cleanup();
	expect(
		[...objects.keys()].filter((key) => key.includes(`/${uploadId}/`)),
	).toEqual([]);
});

test("rejects spoofed bytes and oversized uploads, and fences a processor that races deletion", async () => {
	const { store, objects } = storage();
	let resume: (() => void) | undefined;
	const collection = fileCollection("Files", {
		scope: "application",
		accept: { "image/png": { maxBytes: 4096 } },
		process: async ({ filename }) => {
			if (filename === "reject.png") throw new Error("rejected");
			await new Promise<void>((resolve) => {
				resume = resolve;
			});
			return undefined;
		},
	});
	const files = await collectionHandle(collection, undefined, store);
	const api = fileHttp(store, [collection]);
	const begin = async (
		body: Uint8Array<ArrayBuffer> | string,
		filename = "cover.png",
	) => {
		const { uploadId, uploadRequest } = await files.beginUpload({
			...input,
			filename,
		});
		const result = await api(
			request(uploadRequest.url, {
				method: "PUT",
				headers: { "content-type": "image/png" },
				body,
			}),
		);
		return { uploadId, status: result?.status };
	};
	expect((await begin(new Uint8Array(4097))).status).toBe(413);
	const fake = await begin("not a png");
	expect(await files.completeUpload(fake.uploadId)).toMatchObject({
		status: "rejected",
		reason: "type",
	});
	const bad = await begin(new Uint8Array(await png()), "reject.png");
	expect(await files.completeUpload(bad.uploadId)).toMatchObject({
		status: "rejected",
		reason: "processor",
	});
	const valid = await begin(new Uint8Array(await png()));
	const first = files.completeUpload(valid.uploadId);
	await vi.waitFor(() => expect(resume).toBeDefined());
	expect(await files.completeUpload(valid.uploadId)).toMatchObject({
		status: "processing",
	});
	await files.delete(valid.uploadId);
	resume?.();
	expect(await first).toMatchObject({ status: "deleted" });
	expect(
		[...objects.keys()].some((key) =>
			key.startsWith(`files/${valid.uploadId}/`),
		),
	).toBe(false);
});

test("adopts a compatible legacy original privately and publishes application files through the API route", async () => {
	const { store } = storage();
	const bytes = await png();
	const covers = fileCollection("Covers", {
		scope: "tenant",
		accept: { "image/png": { maxBytes: 4096 } },
		legacy: { bucket: "legacy-bucket" },
	});
	const logos = fileCollection("Logos", {
		scope: "application",
		accept: { "image/png": { maxBytes: 4096 } },
	});
	await store.put("media/owner/old-cover", bytes, "image/png", "*");
	const owner = await collectionHandle(covers, "owner", store);
	const file = await owner.adopt({ ...input, binaryId: "old-cover" });
	expect(file).toMatchObject({ status: "ready", publication: null });
	expect(await owner.adopt({ ...input, binaryId: "old-cover" })).toEqual(file);
	await owner.delete(file.id);
	expect((await store.read("media/owner/old-cover")).status).toBe(200);
	const app = await collectionHandle(logos, undefined, store);
	const api = fileHttp(store, [covers, logos]);
	const upload = await app.beginUpload(input);
	await api(
		request(upload.uploadRequest.url, {
			method: "PUT",
			headers: { "content-type": "image/png" },
			body: new Uint8Array(bytes),
		}),
	);
	await app.completeUpload(upload.uploadId);
	const path = logos.publicUrl(upload.uploadId);
	expect((await api(request(path)))?.status).toBe(404);
	await app.publish(upload.uploadId);
	expect((await api(request(path)))?.status).toBe(200);
	await app.unpublish(upload.uploadId);
	expect((await api(request(path)))?.status).toBe(404);
});

test("recovers with the frozen upload after a storage failure during finalization", async () => {
	const { store, objects } = storage();
	const collection = fileCollection("Files", {
		scope: "application",
		accept: { "image/png": { maxBytes: 4096 } },
	});
	const api = fileHttp(store, [collection]);
	const files = await collectionHandle(collection, undefined, store);
	const upload = await files.beginUpload(input);
	const bytes = new Uint8Array(await png());
	await api(
		request(upload.uploadRequest.url, {
			method: "PUT",
			headers: { "content-type": "image/png" },
			body: bytes,
		}),
	);
	const put = store.put.bind(store);
	store.put = async (key, ...args) => {
		const written = await put(key, ...args);
		if (key.startsWith("files/")) throw new Error("Storage interrupted");
		return written;
	};
	await expect(files.completeUpload(upload.uploadId)).rejects.toThrow(
		"Storage interrupted",
	);
	expect(await files.get(upload.uploadId)).toMatchObject({
		status: "processing",
	});
	expect([...objects.keys()].filter((key) => key.startsWith("files/"))).toEqual(
		[],
	);
	const staged = objects.get(`pending/${upload.uploadId}`);
	if (!staged) throw new Error("Expected staging object.");
	staged.bytes = Buffer.from("late replay");
	store.put = put;
	expect(await files.completeUpload(upload.uploadId)).toMatchObject({
		status: "ready",
		size: bytes.length,
	});
});

test.each(["success", "failure"])(
	"an expired finalizer cannot commit a processor %s before a retry claims the upload",
	async (result) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const startedAt = Date.now();
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const process = vi.fn(async () => {
			entered.resolve();
			await resume.promise;
			if (result === "failure") throw new Error("Stale processor failed");
		});
		const retry = vi.fn(async () => undefined);
		const { store, objects } = storage();
		const collection = fileCollection("Files", {
			scope: "application",
			accept: { "image/png": { maxBytes: 4096 } },
			process: vi
				.fn()
				.mockImplementationOnce(process)
				.mockImplementation(retry),
		});
		const files = await collectionHandle(collection, undefined, store);
		const api = fileHttp(store, [collection]);
		const { uploadId, uploadRequest } = await files.beginUpload({
			...input,
			expiresIn: 60,
		});
		const bytes = new Uint8Array(await png());
		expect(
			(
				await api(
					request(uploadRequest.url, {
						method: "PUT",
						headers: { "content-type": "image/png" },
						body: bytes,
					}),
				)
			)?.status,
		).toBe(204);

		const first = files.completeUpload(uploadId);
		await entered.promise;
		vi.setSystemTime(startedAt + 120_000);
		resume.resolve();
		expect(await first).toMatchObject({ status: "processing" });
		expect(retry).not.toHaveBeenCalled();
		expect(
			[...objects.keys()].filter((key) => key.startsWith("files/")),
		).toEqual([]);

		expect(await files.completeUpload(uploadId)).toMatchObject({
			id: uploadId,
			status: "ready",
			size: bytes.length,
		});
		expect(process).toHaveBeenCalledTimes(1);
		expect(retry).toHaveBeenCalledTimes(1);
		await files.publish(uploadId);
		const read = await api(request(collection.publicUrl(uploadId)));
		expect(read?.status).toBe(200);
		expect(
			new Uint8Array((await read?.arrayBuffer()) ?? new ArrayBuffer(0)),
		).toEqual(bytes);
		expect([...objects.keys()].sort()).toEqual([
			expect.stringMatching(new RegExp(`^files/${uploadId}/`)),
			`records/${uploadId}`,
		]);
	},
);

test.each(["local", "mock S3"])(
	"%s preserves the winner when ready and rejected writes cross the lease deadline",
	async (provider) => {
		const root = await mkdtemp(join(tmpdir(), "telos-lease-test-"));
		try {
			const store =
				provider === "local" ? await localFileStorage(root) : mockedS3Storage();
			delete store.signUpload;
			// Seed staging directly to exercise completion without signing or network.
			const files = await collectionHandle(
				fileCollection("Files", {
					scope: "application",
					accept: { "image/png": { maxBytes: 4096 } },
					process: async ({ filename }) => {
						if (filename === "reject.png") throw new Error("Rejected");
						return undefined;
					},
				}),
				undefined,
				store,
			);
			const put = store.put.bind(store);
			const bytes = await png();
			vi.useFakeTimers({ toFake: ["Date"] });

			for (const status of ["ready", "rejected"] as const) {
				for (const takeover of [false, true]) {
					const { uploadId } = await files.beginUpload({
						...input,
						filename: status === "ready" ? "cover.png" : "reject.png",
						expiresIn: 60,
					});
					await put(`pending/${uploadId}`, bytes, input.contentType, "*");
					const entered = Promise.withResolvers<void>();
					const resume = Promise.withResolvers<void>();
					const successorEntered = Promise.withResolvers<void>();
					const resumeSuccessor = Promise.withResolvers<void>();
					const results: boolean[] = [];
					let writes = 0;
					store.put = async (key, body, type, version) => {
						if (
							key !== `records/${uploadId}` ||
							JSON.parse(Buffer.from(body).toString()).status !== status
						)
							return put(key, body, type, version);
						if (++writes === 1) {
							entered.resolve();
							await resume.promise;
						} else {
							successorEntered.resolve();
							await resumeSuccessor.promise;
						}
						const written = await put(key, body, type, version);
						results.push(written);
						return written;
					};

					const first = files.completeUpload(uploadId);
					await entered.promise;
					vi.setSystemTime(Date.now() + 120_000);
					const successor = takeover
						? files.completeUpload(uploadId)
						: undefined;
					if (successor) await successorEntered.promise;
					resume.resolve();
					expect(await first).toMatchObject({
						status: takeover ? "processing" : status,
					});
					expect(results).toEqual([!takeover]);
					if (successor) {
						resumeSuccessor.resolve();
						expect(await successor).toMatchObject({ status });
						expect(results).toEqual([false, true]);
					}
					expect(await files.completeUpload(uploadId)).toMatchObject({
						status,
					});
					expect(writes).toBe(takeover ? 2 : 1);

					const candidates: string[] = [];
					for await (const key of store.list(`files/${uploadId}/`))
						candidates.push(key);
					expect(candidates).toHaveLength(status === "ready" ? 1 : 0);
					if (candidates[0]) {
						const response = await store.read(candidates[0]);
						expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
					}
					expect(await store.metadata(`snapshots/${uploadId}`)).toBeUndefined();
					expect(await store.metadata(`pending/${uploadId}`)).toBeUndefined();
					store.put = put;
				}
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);

test("a rendition written after deletion returns 404 and leaves no orphan", async () => {
	const { store, objects } = storage();
	const collection = fileCollection("Files", {
		scope: "application",
		accept: { "image/png": { maxBytes: 4096 } },
		renditions: {
			image: imageRenditions({
				presets: { card: { width: 64, height: 36, format: "webp" } },
			}),
		},
	});
	const files = await collectionHandle(collection, undefined, store);
	const api = fileHttp(store, [collection]);
	const { uploadId, uploadRequest } = await files.beginUpload(input);
	expect(
		(
			await api(
				request(uploadRequest.url, {
					method: "PUT",
					headers: { "content-type": "image/png" },
					body: new Uint8Array(await png()),
				}),
			)
		)?.status,
	).toBe(204);
	expect(await files.completeUpload(uploadId)).toMatchObject({
		status: "ready",
	});
	await files.publish(uploadId);

	const entered = Promise.withResolvers<string>();
	const resume = Promise.withResolvers<void>();
	const put = store.put.bind(store);
	const write = vi.fn(put);
	store.put = async (key, ...args) => {
		if (!key.endsWith(".webp")) return put(key, ...args);
		entered.resolve(key);
		await resume.promise;
		return write(key, ...args);
	};
	const path = collection.renditionUrl(uploadId, "image", "card");
	const pending = api(request(path));
	const rendition = await entered.promise;
	expect(await files.delete(uploadId)).toMatchObject({ status: "deleted" });
	expect(objects.has(rendition)).toBe(false);
	resume.resolve();

	expect((await pending)?.status).toBe(404);
	expect(await write.mock.results[0]?.value).toBe(true);
	expect((await api(request(path)))?.status).toBe(404);
	expect([...objects.keys()]).toEqual([`records/${uploadId}`]);
});

test("persists local uploads and publication across storage handles", async () => {
	const root = await mkdtemp(join(tmpdir(), "telos-files-test-"));
	try {
		const collection = fileCollection("Logos", {
			scope: "application",
			accept: { "image/png": { maxBytes: 4096 } },
		});
		const open = async () => {
			const store = await localFileStorage(root);
			return {
				api: fileHttp(store, [collection]),
				files: await collectionHandle(collection, undefined, store),
			};
		};
		const first = await open();
		const session = await first.files.beginUpload(input);
		const bytes = new Uint8Array(await png());
		const uploaded = await first.api(
			request(session.uploadRequest.url, {
				method: "PUT",
				headers: { "content-type": "image/png" },
				body: bytes,
			}),
		);
		expect(uploaded?.status).toBe(204);
		const second = await open();
		expect(await second.files.completeUpload(session.uploadId)).toMatchObject({
			status: "ready",
		});
		await second.files.publish(session.uploadId);
		const third = await open();
		const original = await third.api(
			request(collection.publicUrl(session.uploadId), {
				headers: { range: "bytes=0-7" },
			}),
		);
		expect(original?.status).toBe(206);
		expect(original?.headers.get("content-range")).toBe(
			`bytes 0-7/${bytes.length}`,
		);
		if (!original) throw new Error("Expected a file response.");
		expect(new Uint8Array(await original.arrayBuffer())).toEqual(
			bytes.slice(0, 8),
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("direct uploads trace signing and completion around the provider transfer", async () => {
	const { channel } = await import("node:diagnostics_channel");
	const stream = channel("telos.trace.span");
	const spans: {
		kind: string;
		target: string;
		spanId: string;
		parentSpanId?: string;
	}[] = [];
	const capture = (value: unknown) =>
		spans.push(value as (typeof spans)[number]);
	const { store } = storage();
	let staging = "";
	store.signUpload = async (key) => {
		staging = key;
		return {
			method: "POST",
			url: "https://provider.invalid/private",
			fields: { signature: "private-signature" },
		};
	};
	const collection = fileCollection("Covers", {
		scope: "application",
		accept: { "image/png": { maxBytes: 4096 } },
	});
	const handle = await collectionHandle(collection, undefined, store);
	stream.subscribe(capture);
	try {
		const { uploadId } = await handle.beginUpload(input);
		await store.put(
			staging,
			new Uint8Array(await png()),
			input.contentType,
			"*",
		);
		expect((await handle.completeUpload(uploadId))?.status).toBe("ready");
		const begin = spans.find((s) => s.target === "beginUpload");
		const complete = spans.find((s) => s.target === "completeUpload");
		expect(begin).toBeDefined();
		expect(complete).toBeDefined();
		expect(
			spans.some(
				(s) => s.target === "signUpload" && s.parentSpanId === begin?.spanId,
			),
		).toBe(true);
		expect(
			spans.some(
				(s) => s.target === "read" && s.parentSpanId === complete?.spanId,
			),
		).toBe(true);
		expect(spans.some((s) => s.kind === "file.request")).toBe(false);
	} finally {
		stream.unsubscribe(capture);
	}
});
