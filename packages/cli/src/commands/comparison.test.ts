import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

it("inspects and compares committed source without requiring generated files", () => {
	const root = mkdtempSync(join(tmpdir(), "telos-compare-test-"));
	const app = join(root, "app");
	const cli = join(import.meta.dirname, "../bin/telos.ts");
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: root,
			encoding: "utf8",
			stdio: "pipe",
		}).trim();
	const telos = (...args: string[]) =>
		spawnSync("bun", [cli, ...args], { cwd: app, encoding: "utf8" });
	const source = (
		path: string,
		extra = false,
	) => `import { query } from "telos/api";
import { defineApplication } from "telos/app";
import { defineModule } from "telos/module";
export const list = query({ http: { method: "GET", path: "${path}" } }, async () => ({ notes: [] as string[] }));
export const extra = query({}, async () => ({ ok: true }));
const notes = defineModule({ name: "notes", endpoints: { list${extra ? ", extra" : ""} } });
export default defineApplication({ name: "example", modules: [notes] });`;
	try {
		mkdirSync(app);
		symlinkSync(
			resolve(import.meta.dirname, "../../node_modules"),
			join(root, "node_modules"),
			"dir",
		);
		writeFileSync(join(app, "telos.app.ts"), source("/notes"));
		git("init", "-q");
		git("add", "app/telos.app.ts");
		git(
			"-c",
			"user.name=Telos",
			"-c",
			"user.email=telos@example.com",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-qm",
			"Baseline app",
		);
		const commit = git("rev-parse", "HEAD");

		const catalog = telos("catalog", "--json");
		expect(catalog.stderr).toBe("");
		expect(catalog.status).toBe(0);
		expect(JSON.parse(catalog.stdout).application).toBe("example");
		expect(existsSync(join(app, ".telos"))).toBe(false);
		expect(existsSync(join(app, "telos.catalog.json"))).toBe(false);

		writeFileSync(join(app, "telos.app.ts"), source("/notes", true));
		const diff = telos("diff", "--against", "HEAD", "--json");
		expect(diff.stderr).toBe("");
		expect(diff.status).toBe(0);
		expect(JSON.parse(diff.stdout)).toMatchObject({
			commit,
			changes: [{ item: "operation notes.extra", kind: "added" }],
		});
		const domain = telos("diff", "--against", "HEAD", "--domain");
		expect(domain.stderr).toBe("");
		expect(domain.status).toBe(0);
		expect(domain.stdout).toContain("# Domain Model Diff (vs HEAD)");
		expect(domain.stdout).toContain("notes.extra");
		expect(telos("model", "--diff", "HEAD").stderr).toContain(
			"Use telos diff --against <git-ref> --domain",
		);
		expect(telos("check", "--against", "HEAD").status).toBe(0);

		writeFileSync(join(app, "telos.app.ts"), source("/renamed", true));
		expect(telos("check").status).toBe(0);
		for (const mode of [[], ["--design"]]) {
			const check = telos("check", ...mode, "--against", "HEAD", "--json");
			expect(check.stderr).toBe("");
			expect(check.status).toBe(1);
			expect(JSON.parse(check.stdout)).toMatchObject({
				ok: false,
				baseline: { commit },
				compatibility: [{ kind: "changed_http_route", severity: "breaking" }],
			});
		}
		expect(telos("diff", "--against", "missing").stderr).toContain(
			"Cannot resolve Git ref",
		);
		expect(git("rev-parse", "HEAD")).toBe(commit);
		expect(git("status", "--short", "--untracked-files=no")).toBe(
			"M app/telos.app.ts",
		);
		expect(existsSync(join(app, ".telos"))).toBe(false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 60_000);
