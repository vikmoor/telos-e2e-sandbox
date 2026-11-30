import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildCatalog } from "./catalog.ts";
import { compileApplication } from "./compile.ts";

const exampleRoot = resolve(import.meta.dirname, "../../../examples/notes");

describe("buildCatalog", () => {
	const manifest = compileApplication(exampleRoot);
	const catalog = buildCatalog(exampleRoot, manifest);

	it("describes modules, routes, databases, and layout without file paths", () => {
		expect(catalog.application).toBe("notes");
		expect(catalog.modules.map((module) => module.name)).toEqual([
			"notes",
			"stats",
		]);
		expect(catalog.modules[0]?.databases).toEqual(["Notes"]);
		expect(catalog.modules[1]?.databases).toEqual([]);
		expect(catalog.routes).toContainEqual({
			method: "GET",
			path: "/notes/:id",
			address: "notes.get",
		});
		expect(catalog.databases).toEqual([
			{
				name: "Notes",
				module: "notes",
				migrations: ["0000_initial.sql"],
				fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u),
			},
		]);
		expect(catalog.ports).toEqual([{ name: "Notifications", module: "notes" }]);
		expect(catalog.modules[0]?.ports).toEqual(["Notifications"]);
		expect(catalog.modules[0]?.repositories).toEqual(["Notes"]);
		expect(catalog.modules[0]?.readers).toEqual(["ListNotes"]);
		expect(catalog.modules[0]?.secrets).toEqual(["NotesWebhookUrl"]);
		expect(catalog.secrets).toEqual(["NotesWebhookUrl"]);
		// The notes example names two runtimes, so each module is a service of its own.
		expect(catalog.layout).toEqual({
			kind: "split",
			runtimes: [
				{ name: "notes", modules: ["notes"] },
				{ name: "stats", modules: ["stats"] },
			],
		});
		expect(JSON.stringify(catalog)).not.toContain(".ts");
	});

	it("has a stable fingerprint across builds", () => {
		expect(buildCatalog(exampleRoot, manifest).fingerprint).toBe(
			catalog.fingerprint,
		);
	});

	it("changes the fingerprint when a migration changes", () => {
		const scratch = mkdtempSync(join(tmpdir(), "telos-catalog-"));
		afterAll(() => rmSync(scratch, { recursive: true, force: true }));
		writeFileSync(
			join(scratch, "0001_create_notes.sql"),
			"create table notes (id int);\n",
		);
		const altered = {
			...manifest,
			databases: manifest.databases.map((database) => ({
				...database,
				migrations: scratch,
			})),
		};
		const changed = buildCatalog(exampleRoot, altered);
		expect(changed.databases[0]?.fingerprint).not.toBe(
			catalog.databases[0]?.fingerprint,
		);
		expect(changed.fingerprint).not.toBe(catalog.fingerprint);
	});
});
