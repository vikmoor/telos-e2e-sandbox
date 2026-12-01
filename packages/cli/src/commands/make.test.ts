import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { readManifest } from "@telos/compiler";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { make } from "./make.ts";

let root: string;
const inline = `import { defineModule } from "telos/module";
export default defineModule({ name: "notes", endpoints: {} });
`;

beforeEach(() => {
	root = mkdtempSync(join(import.meta.dirname, "make-fixture-"));
	vi.spyOn(console, "log").mockImplementation(() => undefined);
	writeFileSync(
		join(root, "telos.app.ts"),
		`import { defineApplication } from "telos/app";
import notes from "./notes.ts";
export default defineApplication({ name: "example", modules: [notes] });
`,
	);
	writeFileSync(join(root, "notes.ts"), inline);
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
	vi.restoreAllMocks();
});

it("scaffolds both operation modes and regenerates the typed clients", async () => {
	await make.run({ root, args: ["query", "notes.listRecent"] });
	await make.run({ root, args: ["command", "notes.create"] });

	expect(readManifest(root).apis).toEqual([
		expect.objectContaining({
			address: "notes.create",
			mode: "command",
			expose: false,
		}),
		expect.objectContaining({
			address: "notes.listRecent",
			mode: "query",
			expose: false,
		}),
	]);
	expect(
		readFileSync(join(root, "features/create/create.test.ts"), "utf8"),
	).toContain("await client.create()");
	expect(
		readFileSync(join(root, ".telos/gen/~telos/clients.ts"), "utf8"),
	).toContain("listRecent");
	expect(() =>
		execFileSync(
			"bun",
			[join(import.meta.dirname, "../bin/telos.ts"), "test", "features"],
			{ cwd: root, stdio: "pipe" },
		),
	).not.toThrow();
	await expect(
		make.run({ root, args: ["command", "notes.create"] }),
	).rejects.toThrow('Operation "notes.create" is already registered.');
}, 30_000);

it("prints the manual edit for indirect composition before writing files", async () => {
	const indirect = inline
		.replace("export default", "const endpoints = {};\nexport default")
		.replace("endpoints: {}", "endpoints");
	writeFileSync(join(root, "notes.ts"), indirect);
	await expect(
		make.run({ root, args: ["query", "notes.listRecent"] }),
	).rejects.toThrow(
		'import { listRecent } from "./features/listRecent/listRecent.api.ts";',
	);
	expect(readFileSync(join(root, "notes.ts"), "utf8")).toBe(indirect);
	expect(existsSync(join(root, "features"))).toBe(false);
});

it("restores source and removes generated source files if compilation fails", async () => {
	const invalid = `${inline}\nconst bad: number = "bad";\n`;
	writeFileSync(join(root, "notes.ts"), invalid);
	await expect(
		make.run({ root, args: ["query", "notes.listRecent"] }),
	).rejects.toThrow("TS2322");
	expect(readFileSync(join(root, "notes.ts"), "utf8")).toBe(invalid);
	expect(existsSync(join(root, "features/listRecent/listRecent.api.ts"))).toBe(
		false,
	);
	expect(existsSync(join(root, "features/listRecent/listRecent.test.ts"))).toBe(
		false,
	);
}, 30_000);

it("scaffolds into the configured discovery directory without rewriting the module", async () => {
	const module = inline.replace("endpoints: {}", 'endpoints: "./operations"');
	writeFileSync(join(root, "notes.ts"), module);
	mkdirSync(join(root, "operations"));
	await make.run({ root, args: ["query", "notes.query"] });
	expect(readFileSync(join(root, "notes.ts"), "utf8")).toBe(module);
	expect(existsSync(join(root, "operations/query/query.test.ts"))).toBe(true);
	expect(readManifest(root).apis.map((api) => api.address)).toEqual([
		"notes.query",
	]);
});

it("creates an endpoint in a module that uses default discovery", async () => {
	const source = inline.replace(", endpoints: {}", "");
	writeFileSync(join(root, "notes.ts"), source);
	await make.run({ root, args: ["query", "notes.recent"] });
	expect(readFileSync(join(root, "notes.ts"), "utf8")).toBe(source);
	expect(readManifest(root).apis).toMatchObject([
		{ address: "notes.recent", file: "features/recent/recent.api.ts" },
	]);
});
