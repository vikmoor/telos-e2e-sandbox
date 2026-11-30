import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import type { ControlRequest } from "../runtime/control.ts";
import type { InvocationResult } from "../runtime/invoke.ts";

export function lockHost(directory: string): () => void {
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const path = join(directory, "host.pid");
	if (existsSync(path)) {
		const pid = Number(readFileSync(path, "utf8"));
		let alive = true;
		try {
			if (!Number.isInteger(pid) || pid <= 0) throw new Error();
			process.kill(pid, 0);
		} catch (error) {
			alive = (error as NodeJS.ErrnoException).code === "EPERM";
		}
		if (alive)
			throw new Error(
				`An app host is already running (pid ${pid}); invoke it through its control socket.`,
			);
		unlinkSync(path);
	}
	writeFileSync(path, String(process.pid), { flag: "wx", mode: 0o600 });
	return () => {
		if (existsSync(path) && readFileSync(path, "utf8") === String(process.pid))
			unlinkSync(path);
	};
}

export async function serveControl(
	directory: string,
	dispatch: (request: ControlRequest) => Promise<InvocationResult>,
): Promise<() => Promise<void>> {
	const path = join(directory, "control.sock");
	if (existsSync(path)) unlinkSync(path);
	const server = createServer(async (req, res) => {
		try {
			if (req.method !== "POST" || req.url !== "/") {
				res.writeHead(404);
				res.end();
				return;
			}
			const chunks: Buffer[] = [];
			let size = 0;
			for await (const chunk of req) {
				size += chunk.length;
				if (size > 1024 * 1024)
					throw new Error("Control request exceeds 1 MiB.");
				chunks.push(Buffer.from(chunk));
			}
			const result = await dispatch(
				JSON.parse(Buffer.concat(chunks).toString()),
			);
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify(result));
		} catch (error) {
			res.writeHead(400);
			res.end(
				JSON.stringify({
					ok: false,
					kind: "invalid",
					error: {
						code: "bad_request",
						message: error instanceof Error ? error.message : String(error),
					},
				}),
			);
		}
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(path, resolve);
	});
	chmodSync(path, 0o600);
	return () =>
		new Promise<void>((resolve, reject) => {
			server.close((error) => (error ? reject(error) : resolve()));
		});
}

/** Undefined means no live host; callers may bootstrap one. Never retry a request after it was sent. */
export function callControl(
	directory: string,
	command: ControlRequest,
): Promise<InvocationResult | undefined> {
	const path = join(directory, "control.sock");
	if (!existsSync(path)) return Promise.resolve(undefined);
	return new Promise((resolve, reject) => {
		const req = request(
			{
				socketPath: path,
				method: "POST",
				path: "/",
				headers: { "content-type": "application/json" },
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk) => chunks.push(chunk));
				res.on("end", () => {
					try {
						resolve(JSON.parse(Buffer.concat(chunks).toString()));
					} catch (error) {
						reject(error);
					}
				});
				res.on("error", reject);
			},
		);
		req.on("error", (error) => {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ECONNREFUSED" || code === "ENOENT") resolve(undefined);
			else reject(error);
		});
		req.end(JSON.stringify(command));
	});
}
