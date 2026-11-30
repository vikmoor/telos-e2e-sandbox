import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { compileApplication } from "./compile.ts";
import { openApiDocument } from "./openapi.ts";

const exampleRoot = resolve(import.meta.dirname, "../../../examples/notes");

describe("compileApplication", () => {
	const manifest = compileApplication(exampleRoot);

	it("discovers the app, modules, endpoints, and databases", () => {
		expect(manifest.app.name).toBe("notes");
		expect(manifest.modules.map((module) => module.name)).toEqual([
			"notes",
			"stats",
		]);
		expect(manifest.apis.map((api) => api.address)).toEqual([
			"notes.create",
			"notes.get",
			"notes.list",
			"notes.remove",
			"notes.update",
			"stats.summary",
		]);
		expect(manifest.databases).toEqual([
			{
				name: "Notes",
				module: "notes",
				exportName: "db",
				file: "notes/database/notes.database.ts",
				migrations: "notes/database/migrations",
			},
		]);
	});

	it("discovers ports by registration", () => {
		expect(manifest.ports).toEqual([
			{
				name: "Notifications",
				module: "notes",
				exportName: "notifications",
				file: "notes/ports/notifications/notifications.port.ts",
			},
		]);
	});

	it("discovers secrets by registration, names only", () => {
		expect(manifest.secrets).toEqual([
			{
				name: "NotesWebhookUrl",
				module: "notes",
				exportName: "webhookUrl",
				file: "notes/ports/notifications/notifications.secrets.ts",
			},
		]);
	});

	it("discovers repositories and readers by registration", () => {
		expect(manifest.repositories).toEqual([
			{
				name: "Notes",
				module: "notes",
				exportName: "noteRepository",
				file: "notes/database/repositories/notes.repository.ts",
			},
		]);
		expect(manifest.readers).toEqual([
			{
				name: "ListNotes",
				module: "notes",
				exportName: "listNotesReader",
				file: "notes/features/list/list.reader.ts",
			},
		]);
	});

	it("extracts request and response schemas from handler types", () => {
		const create = manifest.apis.find((api) => api.address === "notes.create");
		expect(create?.request).toEqual({
			kind: "object",
			properties: {
				body: { schema: { kind: "string" }, optional: true },
				title: { schema: { kind: "string" }, optional: false },
			},
		});
		expect(create?.response?.kind).toBe("object");
		const remove = manifest.apis.find((api) => api.address === "notes.remove");
		expect(remove?.response).toBeUndefined();
		const summary = manifest.apis.find(
			(api) => api.address === "stats.summary",
		);
		expect(summary?.request).toBeUndefined();
		expect(summary?.response).toEqual({
			kind: "object",
			properties: {
				count: { schema: { kind: "number" }, optional: false },
				latestTitle: {
					schema: {
						kind: "union",
						variants: [{ kind: "null" }, { kind: "string" }],
					},
					optional: false,
				},
			},
		});
	});

	it("fingerprints contracts deterministically", () => {
		const again = compileApplication(exampleRoot);
		expect(again.apis.map((api) => api.fingerprint)).toEqual(
			manifest.apis.map((api) => api.fingerprint),
		);
		expect(new Set(manifest.apis.map((api) => api.fingerprint)).size).toBe(
			manifest.apis.length,
		);
	});

	it("renders OpenAPI with path and query parameters", () => {
		const document = openApiDocument(manifest) as {
			paths: Record<
				string,
				Record<string, { parameters?: { name: string; in: string }[] }>
			>;
		};
		expect(Object.keys(document.paths).sort()).toEqual([
			"/notes",
			"/notes/{id}",
			"/stats",
		]);
		expect(document.paths["/notes"]?.get?.parameters).toEqual([
			{
				name: "limit",
				in: "query",
				required: false,
				schema: { type: "number" },
			},
		]);
		expect(document.paths["/notes/{id}"]?.patch?.parameters).toEqual([
			{ name: "id", in: "path", required: true, schema: { type: "string" } },
		]);
	});
});
