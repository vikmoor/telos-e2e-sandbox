import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PreviewRecord } from "telos/platform";
import { afterEach, describe, expect, it } from "vitest";
import { localHost } from "./local-host.ts";
import { withWorkspaceLock, workspaceLockPath } from "./local-lock.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
function workspace(): string {
	const root = mkdtempSync(join(tmpdir(), "telos-local-lock-"));
	roots.push(root);
	return root;
}

const preview = (name: string, by: string): PreviewRecord => ({
	name,
	environment: "dev",
	origin: "manual",
	branch: by,
	createdAt: "2026-11-17T00:00:00.000Z",
	expiresAt: "2026-11-18T00:00:00.000Z",
	resources: [],
});

const ROUNDS = 25;

/**
 * A process that waits for `go`, then tries to claim every name first:
 * a preview record created only if absent, a secret set only if unset,
 * and a resource instance put in flight only if it has no record. Prints
 * which it won.
 */
function racer(root: string, go: string, by: string): string {
	const host = resolve(import.meta.dirname, "local-host.ts");
	return `
import { existsSync } from "node:fs";
import { localHost } from ${JSON.stringify(host)};
const host = localHost(${JSON.stringify(root)});
const by = ${JSON.stringify(by)};
while (!existsSync(${JSON.stringify(go)})) await new Promise((r) => setTimeout(r, 1));
const won = { previews: [], secrets: [], resources: [] };
for (let round = 0; round < ${ROUNDS}; round++) {
	const name = "pr-" + round;
	const [previewWon, secretWon, resourceWon] = await Promise.all([
		host.records.putPreviewIfUnchanged("shop", {
			name, environment: "dev", origin: "manual", branch: by,
			createdAt: "2026-11-17T00:00:00.000Z", expiresAt: "2026-11-18T00:00:00.000Z",
			resources: [],
		}, undefined),
		host.secrets.compareAndSet("shop", "queues", name, undefined, by),
		host.records.putResourceIfUnchanged("shop", {
			kind: "database", name: "Shop" + round, owner: { kind: "environment", name: "dev" },
			provider: { aws: { region: "us-east-1" } }, status: "provisioning", source: "telos",
			claim: { id: by, at: "2026-11-17T00:00:00.000Z", by: "cli" },
			createdAt: "2026-11-17T00:00:00.000Z", updatedAt: "2026-11-17T00:00:00.000Z",
		}, undefined),
	]);
	if (previewWon) won.previews.push(name);
	if (secretWon) won.secrets.push(name);
	if (resourceWon) won.resources.push(name);
}
console.log(JSON.stringify(won));
`;
}

type Won = {
	readonly previews: string[];
	readonly secrets: string[];
	readonly resources: string[];
};

function run(script: string): Promise<Won> {
	return new Promise((done, fail) => {
		const child = spawn("bun", [script], { stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		let err = "";
		child.stdout.on("data", (chunk) => {
			out += chunk;
		});
		child.stderr.on("data", (chunk) => {
			err += chunk;
		});
		child.on("error", fail);
		child.on("exit", (code) =>
			code === 0
				? done(JSON.parse(out.trim().split("\n").at(-1) ?? "") as Won)
				: fail(new Error(`racer exited ${code}: ${err}`)),
		);
	});
}

describe("the local host's conditional writes across processes", () => {
	it("lets exactly one of two processes claim each record, preview, secret, and instance alike", async () => {
		const root = workspace();
		const scripts = join(workspace(), "scripts");
		mkdirSync(scripts);
		const go = join(scripts, "go");
		const a = join(scripts, "a.ts");
		const b = join(scripts, "b.ts");
		writeFileSync(a, racer(root, go, "a"));
		writeFileSync(b, racer(root, go, "b"));
		const racing = Promise.all([run(a), run(b)]);
		// Both start, load, and wait; then both go at once.
		await new Promise((r) => setTimeout(r, 500));
		writeFileSync(go, "");
		const [first, second] = await racing;
		const host = localHost(root);
		for (let round = 0; round < ROUNDS; round++) {
			const name = `pr-${round}`;
			const previewWinners = [first, second].filter((won) =>
				won.previews.includes(name),
			);
			expect(previewWinners, name).toHaveLength(1);
			const winner = previewWinners[0] === first ? "a" : "b";
			// What is stored is the winner's: no loser believed it held the claim.
			expect((await host.records.getPreview("shop", name))?.branch).toBe(
				winner,
			);
			const secretWinners = [first, second].filter((won) =>
				won.secrets.includes(name),
			);
			expect(secretWinners, name).toHaveLength(1);
			expect(await host.secrets.get("shop", "queues", name)).toBe(
				secretWinners[0] === first ? "a" : "b",
			);
			const resourceWinners = [first, second].filter((won) =>
				won.resources.includes(name),
			);
			expect(resourceWinners, name).toHaveLength(1);
			const stored = await host.records.getResource(
				"shop",
				"dev",
				"database",
				`Shop${round}`,
			);
			expect(stored?.status === "provisioning" && stored.claim).toMatchObject({
				id: resourceWinners[0] === first ? "a" : "b",
			});
		}
		// Released, and no temporary file left behind.
		expect(existsSync(workspaceLockPath(root))).toBe(false);
		expect(
			readdirSync(join(root, ".telos", "resources", "dev")).filter(
				(file) => !file.endsWith(".json"),
			),
		).toEqual([]);
	}, 30_000);

	it("fails, changing nothing, while another live process holds the lock past the wait", async () => {
		const root = workspace();
		mkdirSync(join(root, ".telos"), { recursive: true });
		writeFileSync(
			workspaceLockPath(root),
			JSON.stringify({ pid: process.pid, token: "other", at: Date.now() }),
		);
		const host = localHost(root, { lock: { waitMs: 50 } });
		await expect(
			host.records.putPreviewIfUnchanged(
				"shop",
				preview("pr-1", "a"),
				undefined,
			),
		).rejects.toThrow(/another telos may be running in this workspace/u);
		await expect(
			host.secrets.compareAndSet("shop", "queues", "runs", undefined, "x"),
		).rejects.toThrow(/another telos may be running in this workspace/u);
		expect(await host.records.getPreview("shop", "pr-1")).toBeUndefined();
		expect(await host.secrets.get("shop", "queues", "runs")).toBeUndefined();
		// The other holder's lock is left as it was.
		expect(existsSync(workspaceLockPath(root))).toBe(true);
	});

	it("never takes over a lock, however old, and names the file, its holder, and what to do", async () => {
		const root = workspace();
		mkdirSync(join(root, ".telos"), { recursive: true });
		const path = workspaceLockPath(root);
		// Left by a process that may well have died, long ago.
		const left = JSON.stringify({ pid: 999_999_999, token: "old", at: 0 });
		writeFileSync(path, left);
		let ran = false;
		const failure = withWorkspaceLock(
			root,
			() => {
				ran = true;
			},
			{ waitMs: 50 },
		);
		await expect(failure).rejects.toThrow(
			`Could not take the workspace lock ${path} within 0.05s: another telos may be running in this workspace. It was taken by process 999999999 at 1970-01-01T00:00:00.000Z. If none is, delete ${path} and run the command again.`,
		);
		expect(ran).toBe(false);
		expect(readFileSync(path, "utf8")).toBe(left);
	});

	it("serializes the operations of one process too, and releases only its own lock", async () => {
		const root = workspace();
		const order: string[] = [];
		let release = () => {};
		const held = new Promise<void>((done) => {
			release = done;
		});
		const first = withWorkspaceLock(root, async () => {
			order.push("first in");
			await held;
			order.push("first out");
		});
		await new Promise((r) => setTimeout(r, 20));
		const second = withWorkspaceLock(root, () => {
			order.push("second");
		});
		await new Promise((r) => setTimeout(r, 50));
		expect(order).toEqual(["first in"]);
		release();
		await Promise.all([first, second]);
		expect(order).toEqual(["first in", "first out", "second"]);
		// Two hosts over one directory in one process: of two claims, one.
		const [left, right] = [localHost(root), localHost(root)];
		const claims = await Promise.all([
			left.records.putPreviewIfUnchanged(
				"shop",
				preview("pr-9", "l"),
				undefined,
			),
			right.records.putPreviewIfUnchanged(
				"shop",
				preview("pr-9", "r"),
				undefined,
			),
		]);
		expect(claims.filter(Boolean)).toHaveLength(1);
	});
});
