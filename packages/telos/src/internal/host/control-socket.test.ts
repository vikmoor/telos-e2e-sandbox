import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { callControl, lockHost, serveControl } from "./control-socket.ts";

it("allows CLI access through a user-only socket while excluding a second host", async () => {
	const directory = mkdtempSync(join(tmpdir(), "telos-control-"));
	const unlock = lockHost(directory);
	let stop: (() => Promise<void>) | undefined;
	try {
		expect(() => lockHost(directory)).toThrow(/already running/);
		stop = await serveControl(directory, async (request) => ({
			ok: true,
			value: request.action,
		}));
		expect(statSync(join(directory, "control.sock")).mode & 0o777).toBe(0o600);
		expect(await callControl(directory, { action: "list" })).toEqual({
			ok: true,
			value: "list",
		});
	} finally {
		await stop?.();
		unlock();
		rmSync(directory, { recursive: true, force: true });
	}
});

it("recovers a dead host lock and reports an absent socket without invoking anything", async () => {
	const directory = mkdtempSync(join(tmpdir(), "telos-control-"));
	try {
		writeFileSync(join(directory, "host.pid"), "2147483647");
		const unlock = lockHost(directory);
		expect(await callControl(directory, { action: "list" })).toBeUndefined();
		unlock();
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
