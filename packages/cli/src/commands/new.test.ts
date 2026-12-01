import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("creates a standalone starter outside the workspace without overwriting an app", () => {
	const root = mkdtempSync(join(tmpdir(), "telos-new-test-"));
	const cli = join(import.meta.dirname, "../bin/telos.ts");
	const destination = join(root, "demo-notes");
	try {
		const run = () =>
			execFileSync("bun", [cli, "new", "demo-notes", "--no-install"], {
				cwd: root,
				encoding: "utf8",
				stdio: "pipe",
			});
		expect(run()).toContain("bun install");
		const manifest = readFileSync(join(destination, "package.json"), "utf8");
		expect(JSON.parse(manifest)).toMatchObject({
			name: "demo-notes",
			dependencies: { telos: "file:vendor/telos/telos.tgz" },
			devDependencies: { "@telos/cli": "file:vendor/telos/cli.tgz" },
		});
		expect(readFileSync(join(destination, "telos.app.ts"), "utf8")).toContain(
			'name: "demo-notes"',
		);
		expect(existsSync(join(destination, "vendor/telos/cli.tgz"))).toBe(true);
		expect(existsSync(join(destination, ".gitignore"))).toBe(true);
		expect(existsSync(join(destination, "node_modules"))).toBe(false);
		expect(() => run()).toThrow("Destination already exists");
		expect(readFileSync(join(destination, "package.json"), "utf8")).toBe(
			manifest,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 30_000);
