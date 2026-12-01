import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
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

test("the checkout ignores previous AWS workspace bindings", async () => {
	const root = checkout();
	mkdirSync(join(root, ".telos"));
	writeFileSync(
		join(root, ".telos", "workspace.json"),
		'{"account":"111111111111","region":"us-east-2"}',
	);
	vi.stubEnv("TELOS_WORKSPACE", "unavailable workspace");
	expect((await loadHost(root)).name).toBe("local");
	expect(Object.keys((await loadConfig(root)).environments)).toEqual(["local"]);
});

test("the built-in local environment works offline and snapshots take precedence", async () => {
	const root = checkout();
	vi.stubEnv("TELOS_WORKSPACE", "unavailable workspace");
	expect((await loadHost(root, "local")).name).toBe("local");
	expect(
		(await loadConfig(root, { stage: "local" })).environments.local?.provider
			.name,
	).toBe("local");
	const snapshot = { host: localHost(root), environments: {} };
	overrideConfig(root, snapshot);
	expect(await loadConfig(root, { stage: "local" })).toBe(snapshot);
});

test("checkout-local settings always resolve to the built-in environment", async () => {
	vi.stubEnv("TELOS_WORKSPACE", "");
	const root = checkout();
	mkdirSync(join(root, ".telos", "gen"), { recursive: true });
	writeFileSync(
		join(root, ".telos", "gen", "manifest.json"),
		JSON.stringify({ app: { name: "example" } }),
	);
	writeFileSync(
		join(root, "telos.config.ts"),
		'throw new Error("legacy config must never run");',
	);
	await localHost(root).records.putConfigIfUnchanged(
		"example",
		{ version: 5, environments: { staging: { provider: { local: {} } } } },
		undefined,
	);
	const config = await loadConfig(root);
	expect(config.environments.local?.provider.name).toBe("local");
	expect(Object.keys(config.environments)).toEqual(["local"]);
	expect(
		Object.keys((await loadConfig(root, { stage: "local" })).environments),
	).toEqual(["local"]);
});
