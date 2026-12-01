import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
	link,
	mkdir,
	readdir,
	realpath,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import type { BrowserUpload } from "./types.ts";

export type FileObject = {
	readonly version: string;
	readonly size: number;
	readonly contentType: string;
};

export interface FileStorage {
	metadata(key: string): Promise<FileObject | undefined>;
	read(key: string, request?: Request): Promise<Response>;
	/** For records, apply the version check atomically with the write. */
	put(
		key: string,
		bytes: Uint8Array,
		type: string,
		ifMatch?: string,
	): Promise<boolean>;
	remove(key: string): Promise<void>;
	list(prefix: string): AsyncIterable<string>;
	signUpload?(
		key: string,
		type: string,
		limit: number,
		expiresIn: number,
	): Promise<BrowserUpload>;
	signRead?(
		key: string,
		method: "GET" | "HEAD",
		expiresIn: number,
	): Promise<string>;
	legacy?(
		bucket: string,
		region: string | undefined,
		key: string,
	): Promise<Response>;
}

export const privateCache = "private, no-store";
export const localFileDirectory = "_telos-files";

type SqlValue = string | Uint8Array;
interface SqlStatement<Row> {
	get(...args: SqlValue[]): Row | null | undefined;
	all(): Row[];
	run(...args: SqlValue[]): { changes: number | bigint };
}
interface LocalDatabase {
	exec(sql: string): void;
	query?<Row>(sql: string): SqlStatement<Row>;
	prepare?<Row>(sql: string): SqlStatement<Row>;
	close(): void;
}
type LocalRow = { body: Uint8Array; type: string; version: string };
const isRecord = (key: string) => key.startsWith("records/");

export async function localFileStorage(root: string): Promise<FileStorage> {
	await mkdir(root, { recursive: true, mode: 0o700 });
	const sqlite = process.versions.bun ? "bun:sqlite" : "node:sqlite";
	const { Database, DatabaseSync } = (await import(sqlite)) as {
		Database: new (path: string) => LocalDatabase;
		DatabaseSync: new (path: string) => LocalDatabase;
	};
	const Open = Database ?? DatabaseSync;

	function database<T>(
		operation: (
			statement: <Row = never>(sql: string) => SqlStatement<Row>,
		) => T,
	) {
		const db = new Open(join(root, "records.sqlite"));
		try {
			db.exec("PRAGMA busy_timeout = 5000");
			db.exec(
				"CREATE TABLE IF NOT EXISTS records (key TEXT PRIMARY KEY, body BLOB NOT NULL, type TEXT NOT NULL, version TEXT NOT NULL)",
			);
			const statement = db.query?.bind(db) ?? db.prepare?.bind(db);
			if (!statement) throw new Error("Missing SQLite statement support.");
			return operation(statement);
		} finally {
			db.close();
		}
	}
	function row(key: string) {
		return database((query) =>
			query<LocalRow>(
				"SELECT body, type, version FROM records WHERE key = ?",
			).get(key),
		);
	}

	const objectPath = (key: string) => join(root, "objects", key);
	const bodyPath = (key: string) => join(objectPath(key), ".body");
	async function fileInfo(path: string) {
		try {
			const info = await stat(path, { bigint: true });
			if (info.isFile()) return info;
		} catch (error) {
			if (
				!["ENOENT", "ENOTDIR"].includes(
					(error as NodeJS.ErrnoException).code ?? "",
				)
			)
				throw error;
		}
	}
	async function diskResponse(path: string, request?: Request) {
		const info = await fileInfo(path);
		if (!info) return new Response(null, { status: 404 });
		const size = Number(info.size);
		const headers = new Headers({
			"content-length": String(size),
			"accept-ranges": "bytes",
		});
		const range = request?.method === "GET" && request.headers.get("range");
		const match = range && /^bytes=(\d*)-(\d*)$/u.exec(range);
		let start = 0;
		let end = size - 1;
		if (match) {
			const [, first, last] = match;
			start = first ? Number(first) : Math.max(0, size - Number(last));
			end = first && last ? Math.min(end, Number(last)) : end;
			if ((!first && !last) || start > end)
				return new Response(null, {
					status: 416,
					headers: { "content-range": `bytes */${size}` },
				});
			headers.set("content-range", `bytes ${start}-${end}/${size}`);
			headers.set("content-length", String(end - start + 1));
		}
		return new Response(
			request?.method === "HEAD" || !size
				? null
				: (Readable.toWeb(
						createReadStream(path, { start, end }),
					) as ReadableStream),
			{ status: match ? 206 : 200, headers },
		);
	}
	return {
		async metadata(key) {
			if (isRecord(key)) {
				const record = row(key);
				return record
					? {
							version: record.version,
							size: record.body.length,
							contentType: record.type,
						}
					: undefined;
			}
			const info = await fileInfo(bodyPath(key));
			return info
				? {
						version: [info.ino, info.ctimeNs].join(":"),
						size: Number(info.size),
						contentType: "",
					}
				: undefined;
		},
		async read(key, request) {
			if (!isRecord(key)) return diskResponse(bodyPath(key), request);
			const record = row(key);
			return record
				? new Response(Buffer.from(record.body), {
						headers: { etag: record.version },
					})
				: new Response(null, { status: 404 });
		},
		async put(key, bytes, type, ifMatch) {
			if (isRecord(key)) {
				const version = randomUUID();
				return database((query) =>
					Boolean(
						ifMatch === "*"
							? query("INSERT OR IGNORE INTO records VALUES (?, ?, ?, ?)").run(
									key,
									bytes,
									type,
									version,
								).changes
							: query(
									"UPDATE records SET body = ?, type = ?, version = ? WHERE key = ? AND version = ?",
								).run(bytes, type, version, key, ifMatch ?? "").changes,
					),
				);
			}
			const path = bodyPath(key);
			await mkdir(dirname(path), { recursive: true, mode: 0o700 });
			// Hard-link a fully written file so readers never observe partial bytes.
			const temporary = join(root, randomUUID());
			try {
				await writeFile(temporary, bytes, { mode: 0o600 });
				await link(temporary, path);
				return true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
				throw error;
			} finally {
				await rm(temporary, { force: true });
			}
		},
		async remove(key) {
			await rm(bodyPath(key), { force: true });
		},
		async *list(prefix) {
			if (prefix === "records/") {
				for (const { key } of database((query) =>
					query<{ key: string }>("SELECT key FROM records").all(),
				))
					yield key;
				return;
			}
			try {
				for (const item of await readdir(objectPath(prefix), {
					recursive: true,
					withFileTypes: true,
				})) {
					if (item.isFile() && item.name === ".body")
						yield item.parentPath.slice(objectPath("").length + 1);
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		},
		async legacy(bucket, _region, key) {
			const path = join(dirname(root), bucket, key, ".source");
			try {
				if ((await realpath(path)) !== path)
					return new Response(null, { status: 404 });
			} catch (error) {
				if (
					["ENOENT", "ENOTDIR"].includes(
						(error as NodeJS.ErrnoException).code ?? "",
					)
				)
					return new Response(null, { status: 404 });
				throw error;
			}
			return diskResponse(path);
		},
	};
}

export function secretHash(value: string) {
	return createHash("sha256").update(value).digest("hex");
}

let current:
	| { readonly key: string; readonly binding: Promise<FileStorage> }
	| undefined;

export async function storageFromEnvironment(): Promise<
	FileStorage | undefined
> {
	const root = process.env.TELOS_FILE_DIRECTORY;
	const bucket = process.env.TELOS_FILE_BUCKET;
	const region = process.env.TELOS_FILE_REGION;
	if (!root && !bucket) return;
	const key = JSON.stringify(root ? ["local", root] : ["s3", bucket, region]);
	if (current?.key === key) return current.binding;
	const binding = root
		? localFileStorage(root)
		: import("./s3.ts").then(({ s3FileStorage }) =>
				s3FileStorage(bucket ?? "", region),
			);
	current = { key, binding };
	try {
		return await binding;
	} catch (error) {
		if (current.binding === binding) current = undefined;
		throw error;
	}
}
