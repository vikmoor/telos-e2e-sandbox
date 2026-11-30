import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
	forgetConfig,
	loadConfig,
	loadHost,
	overrideConfig,
} from "./config.ts";
import { localHost } from "./local-host.ts";
import { saveWorkspaceBinding } from "./workspace.ts";

const roots: string[] = [];
function checkout() {
	const root = mkdtempSync(join(tmpdir(), "telos-config-"));
	roots.push(root);
	return root;
}

afterEach(() => {
	vi.unstubAllEnvs();
	for (const root of roots.splice(0)) {
		forgetConfig(root);
		rmSync(root, { recursive: true, force: true });
	}
});

test("a new checkout can use the local provider without writing a config", async () => {
	vi.stubEnv("TELOS_WORKSPACE", "");
	const root = checkout();
	const config = await loadConfig(root);
	expect(config.environments.local?.provider.name).toBe("local");
	expect((await loadHost(root, "local")).name).toBe("local");
	expect(existsSync(join(root, ".telos"))).toBe(false);
});

test("workspace bindings stay in the checkout and CI can override them", async () => {
	vi.stubEnv("TELOS_WORKSPACE", "");
	const root = checkout();
	const binding = { account: "111111111111", region: "us-east-2" };
	await saveWorkspaceBinding(root, binding, false);
	await expect(saveWorkspaceBinding(root, binding, false)).rejects.toThrow(
		"--force",
	);
	expect(await loadHost(root)).toMatchObject({ name: "aws", aws: binding });
	expect((await loadHost(checkout())).name).toBe("local");
	vi.stubEnv(
		"TELOS_WORKSPACE",
		JSON.stringify({ ...binding, account: "222222222222" }),
	);
	expect(await loadHost(root)).toMatchObject({
		aws: { account: "222222222222" },
	});
	expect(existsSync(join(root, "telos.config.ts"))).toBe(false);
});

test("the built-in local environment works offline and snapshots take precedence", async () => {
	const root = checkout();
	vi.stubEnv("TELOS_WORKSPACE", "unavailable workspace");
	expect((await loadHost(root, "local")).name).toBe("local");
	expect(
		(await loadConfig(root, { stage: "local" })).environments.local?.provider
			.name,
	).toBe("local");
	await expect(loadHost(root)).rejects.toThrow("TELOS_WORKSPACE");
	const snapshot = { host: localHost(root), environments: {} };
	overrideConfig(root, snapshot);
	expect(await loadConfig(root, { stage: "local" })).toBe(snapshot);
});
