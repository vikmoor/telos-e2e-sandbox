import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { BucketBody, BucketStore } from "../../bucket/index.ts";
import { type BucketBinding, bucketContentType, pageLimit } from "./types.ts";

type Metadata = { key: string; contentType: string };

function missing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function* encode(metadata: Metadata, body: BucketBody) {
	const header = Buffer.from(JSON.stringify(metadata));
	const size = Buffer.alloc(4);
	size.writeUInt32BE(header.length);
	yield size;
	yield header;
	if (body instanceof Uint8Array) yield body;
	else yield* body instanceof Blob ? body.stream() : body;
}

export function localBucket({
	directory,
}: Extract<BucketBinding, { kind: "local" }>): BucketStore {
	const pathFor = (key: string) =>
		join(directory, createHash("sha256").update(key).digest("hex"));

	async function read(path: string) {
		const file = await open(path, "r").catch((error: unknown) => {
			if (!missing(error)) throw error;
		});
		if (!file) return undefined;
		try {
			const size = Buffer.alloc(4);
			const stat = await file.stat();
			const frame = await file.read(size, 0, size.length, 0);
			const length = size.readUInt32BE();
			if (frame.bytesRead !== size.length || length > stat.size - size.length)
				throw new Error("Incomplete bucket metadata.");
			const header = Buffer.alloc(length);
			const { bytesRead } = await file.read(
				header,
				0,
				header.length,
				size.length,
			);
			if (bytesRead !== header.length)
				throw new Error("Incomplete bucket metadata.");
			const metadata = JSON.parse(header.toString()) as Metadata;
			const offset = size.length + header.length;
			return {
				file,
				offset,
				object: {
					key: metadata.key,
					contentType: metadata.contentType,
					lastModified: stat.mtime,
					size: stat.size - offset,
				},
			};
		} catch (error) {
			await file.close();
			throw error;
		}
	}

	return {
		async put(key, body, options) {
			await mkdir(directory, { recursive: true });
			const temporary = join(directory, `.${randomUUID()}`);
			const metadata = { key, contentType: bucketContentType(body, options) };
			try {
				await pipeline(
					encode(metadata, body),
					createWriteStream(temporary, { flags: "wx", mode: 0o600 }),
				);
				await rename(temporary, pathFor(key));
			} finally {
				await rm(temporary, { force: true });
			}
		},
		async get(key) {
			const entry = await read(pathFor(key));
			if (!entry) return undefined;
			return {
				...entry.object,
				body: Readable.toWeb(
					entry.file.createReadStream({ start: entry.offset }),
				) as ReadableStream<Uint8Array>,
			};
		},
		async head(key) {
			const entry = await read(pathFor(key));
			if (!entry) return undefined;
			await entry.file.close();
			return entry.object;
		},
		async delete(key) {
			await rm(pathFor(key), { force: true });
		},
		async list({ prefix = "", cursor, limit } = {}) {
			const max = pageLimit(limit);
			const after =
				cursor === undefined ? undefined : Buffer.from(cursor, "base64url");
			const paths = await readdir(directory).catch((error: unknown) => {
				if (!missing(error)) throw error;
				return [];
			});
			const matches = [];
			for (const name of paths) {
				if (!/^[a-f0-9]{64}$/u.test(name)) continue;
				const entry = await read(join(directory, name));
				if (!entry) continue;
				await entry.file.close();
				const { key, size, lastModified } = entry.object;
				const order = Buffer.from(key);
				if (
					key.startsWith(prefix) &&
					(after === undefined || Buffer.compare(order, after) > 0)
				)
					matches.push({ order, object: { key, size, lastModified } });
			}
			matches.sort((a, b) => Buffer.compare(a.order, b.order));
			const next = matches.length > max ? matches[max - 1]?.order : undefined;
			return {
				objects: matches.slice(0, max).map(({ object }) => object),
				...(next === undefined ? {} : { cursor: next.toString("base64url") }),
			};
		},
	};
}
