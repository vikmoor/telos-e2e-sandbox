import { randomBytes } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

/** How long a local host waits for its workspace lock. */
export type LockTiming = {
	/** How long to wait for another process before giving up. 10 seconds by default. */
	readonly waitMs?: number;
};

const WAIT_MS = 10_000;

/** Who holds a lock, as written in its file. */
type Holder = {
	readonly pid: number;
	readonly token: string;
	readonly at: number;
};

/** The workspace lock of the `.telos` directory under `root`. */
export function workspaceLockPath(root: string): string {
	return join(root, ".telos", "host.lock");
}

function errorCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Create `path` only if it does not exist, holding `content`. False when it exists. */
function createExclusive(path: string, content: string): boolean {
	let fd: number;
	try {
		fd = openSync(path, "wx", 0o600);
	} catch (error) {
		if (errorCode(error) === "EEXIST") return false;
		throw error;
	}
	try {
		writeSync(fd, content);
	} finally {
		closeSync(fd);
	}
	return true;
}

/** The lock file's text, or undefined when there is none. */
function readLock(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	}
}

function parseHolder(text: string): Holder | undefined {
	try {
		const holder = JSON.parse(text) as Partial<Holder>;
		return typeof holder.pid === "number" && typeof holder.at === "number"
			? (holder as Holder)
			: undefined;
	} catch {
		return undefined;
	}
}

function busy(path: string, waitMs: number): Error {
	const holder = parseHolder(readLock(path) ?? "");
	const who = holder
		? ` It was taken by process ${holder.pid} at ${new Date(holder.at).toISOString()}.`
		: "";
	return new Error(
		`Could not take the workspace lock ${path} within ${waitMs / 1000}s: another telos may be running in this workspace.${who} If none is, delete ${path} and run the command again.`,
	);
}

const sleep = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Run `work` holding the workspace lock of `root`: an exclusively created
 * file (`.telos/host.lock`) naming this process. Every process using a
 * local host on the same directory takes it before a comparison and the
 * write that depends on it, so of two that read the same record, one
 * writes and the other finds the record changed. Operations of one process
 * take it too, so they cannot interleave either. Waits up to `waitMs` for
 * another holder, then fails without running `work`, naming the lock file:
 * a lock is never taken over, however old, since its holder may be alive
 * but slow. One left by a process that died stays until it is deleted.
 */
export async function withWorkspaceLock<T>(
	root: string,
	work: () => Promise<T> | T,
	timing: LockTiming = {},
): Promise<T> {
	const waitMs = timing.waitMs ?? WAIT_MS;
	const path = workspaceLockPath(root);
	mkdirSync(dirname(path), { recursive: true });
	const holder: Holder = {
		pid: process.pid,
		token: randomBytes(12).toString("hex"),
		at: Date.now(),
	};
	const text = JSON.stringify(holder);
	const deadline = Date.now() + waitMs;
	for (let delay = 2; ; delay = Math.min(delay * 2, 50)) {
		if (createExclusive(path, text)) break;
		if (Date.now() >= deadline) throw busy(path, waitMs);
		await sleep(delay + Math.random() * delay);
	}
	try {
		return await work();
	} finally {
		// Only our own: someone may have deleted ours and taken it meanwhile.
		if (readLock(path) === text) rmSync(path, { force: true });
	}
}

/**
 * Replace the file at `path` with `content` in one step: written to a
 * temporary file in the same directory, then renamed over it, so a reader
 * in any process sees the old file or the new one, never part of either.
 */
export function writeFileAtomic(
	path: string,
	content: string,
	mode?: number,
): void {
	mkdirSync(dirname(path), { recursive: true });
	const temporary = join(
		dirname(path),
		`.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
	);
	try {
		writeFileSync(temporary, content, mode === undefined ? {} : { mode });
		renameSync(temporary, path);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
}
