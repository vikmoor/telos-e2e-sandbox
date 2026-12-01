import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildCatalog } from "./catalog.ts";
import { compileApplication } from "./compile.ts";
import { CompilationError } from "./diagnostics.ts";
import { generate } from "./generate.ts";

const scratch: string[] = [];
afterEach(() => {
	for (const root of scratch.splice(0))
		rmSync(root, { recursive: true, force: true });
});

function fixture(files: Record<string, string>): string {
	// Stay inside the workspace so normal package resolution finds telos.
	const root = mkdtempSync(
		resolve(import.meta.dirname, "../fixtures/composition-"),
	);
	scratch.push(root);
	const contents = {
		"tsconfig.json": JSON.stringify({
			extends: "../../../../tsconfig.base.json",
		}),
		"telos.app.ts": `import { defineApplication } from "telos/app";
   import module from "./composition.ts";
   export default defineApplication({ name: "example", modules: [module] });`,
		"composition.ts": `import { defineModule } from "telos/module";
   import { implementation } from "./handlers.ts";
   export default defineModule({ name: "notes", discover: false, endpoints: { get: implementation } });`,
		"handlers.ts": `import { query } from "telos/api";
   export const implementation = query({ http: { method: "GET", path: "/notes/:id" } }, async (input: { id: string }) => ({ id: input.id }));`,
		...files,
	};
	for (const [file, content] of Object.entries(contents)) {
		const path = join(root, file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content);
	}
	return root;
}

describe("explicit composition", () => {
	it("preserves Standard Schema input/output when the entire options object is shared", () => {
		const root = fixture({
			"shared.ts": `export const input = { "~standard": {
version: 1 as const, vendor: "test", validate: (_value: unknown) => ({ value: { count: 1 } }),
types: undefined as { input: { count: string }; output: { count: number } } | undefined
} };
export const options = { input } as const;`,
			"handlers.ts": `import { query } from "telos/api";
import { options } from "./shared.ts";
export const implementation = query(options, async (input) => ({ count: input.count }));`,
		});
		expect(compileApplication(root).apis[0]).toMatchObject({
			request: {
				kind: "object",
				properties: { count: { schema: { kind: "string" } } },
			},
			response: {
				kind: "object",
				properties: { count: { schema: { kind: "number" } } },
			},
			refined: true,
		});
	});

	it("emits precise failure and data types for browser and enqueue-only clients", () => {
		const root = fixture({
			"handlers.ts": `import { query, command, fail, ok } from "telos/api";
import "./consumer.ts";
export const implementation = command({ background: { mode: "required" }, errors: { missing: 404 } }, async (input: { id: string }) => input.id ? ok({ id: input.id }) : fail("missing"));
export const exposed = query({ http: { method: "GET", path: "/item/:id" }, errors: { missing: 404 } }, async (input: { id: string }) => input.id ? ok({ id: input.id }) : fail("missing"));`,
			"composition.ts": `import { defineModule } from "telos/module";
import { implementation, exposed } from "./handlers.ts";
export default defineModule({ name: "notes", endpoints: { get: implementation, exposed } });`,
			"consumer.ts": `import { notes as browser } from "~telos/browser";
import { notes } from "~telos/clients";
import { failureOf, type InputOf, type OutputOf } from "telos/browser";
export function check(error: unknown) {
const input: InputOf<typeof notes.get> = { id: "1" };
const result: OutputOf<typeof notes.get> = { id: "1" };
const failure = failureOf(browser.exposed, error);
if (failure) {
  // @ts-expect-error undeclared failure
  failure.code === "misspelled";
}
// @ts-expect-error required-background clients are not callable
notes.get(input);
browser.exposed(input, { signal: new AbortController().signal });
return result;
}`,
		});
		expect(compileApplication(root).apis).toHaveLength(2);
	});

	it("compiles imported shared options, spreads and shorthand with identical fingerprints", () => {
		const root = fixture({
			"shared.ts": `export const errors = { missing: 404 } as const;
export const route = { http: { method: "GET", path: "/notes/:id" } } as const;
throw new Error("Do not evaluate shared options");`,
			"handlers.ts": `import { query, fail, ok } from "telos/api";
import { errors, route } from "./shared.ts";
const options = { ...route, errors } as const;
export const implementation = query(options, async (input: { id: string }) => input.id ? ok({ id: input.id }) : fail("missing"));`,
		});
		const shared = compileApplication(root).apis[0];
		expect(shared?.errors).toEqual({ missing: { status: 404 } });
		writeFileSync(
			join(root, "handlers.ts"),
			`import { query, fail, ok } from "telos/api";
export const implementation = query({ http: { method: "GET", path: "/notes/:id" }, errors: { missing: 404 } }, async (input: { id: string }) => input.id ? ok({ id: input.id }) : fail("missing"));`,
		);
		expect(compileApplication(root).apis[0]?.fingerprint).toBe(
			shared?.fingerprint,
		);
	});

	it.each([
		["let errors = { missing: 404 };", "errors", /const literal/u],
		[
			"const errors = { missing: 404 };",
			"{ ...errors, missing: 409 }",
			/duplicate key/u,
		],
		["const errors = { ...errors };", "errors", /cyclic/u],
		["const errors = () => ({ missing: 404 });", "errors()", /literal/u],
	])(
		"rejects non-static or ambiguous shared options: %s",
		(declaration, errors, message) => {
			const root = fixture({
				"handlers.ts": `import { query, fail } from "telos/api"; ${declaration}
export const implementation = query({ errors: ${errors} }, async () => fail("missing"));`,
			});
			expect(() => compileApplication(root)).toThrow(message);
		},
	);

	it("follows aliases, barrel exports, namespace imports, and const composition without evaluating modules", () => {
		const root = fixture({
			"handlers.ts": `import { query as endpoint } from "telos/api";
    export const unrelated = Math.random;
    export const implementation = endpoint({}, async (input: { id: string }) => input.id);
    export const ignored = endpoint({}, async () => new Date());
    throw new Error("Compilation must not execute modules");`,
			"barrel.ts": `export { implementation as read } from "./handlers.ts";`,
			"composition.ts": `import { defineModule as module } from "telos/module";
    import * as operations from "./barrel.ts";
    const endpoints = { get: operations.read } as const;
    const options = { name: "notes", endpoints };
    export const notes = module(options);`,
			"telos.app.ts": `import * as telos from "telos/app";
    import { notes as registered } from "./composition.ts";
    const modules = [registered] as const;
    const application = telos.defineApplication({ name: "example", modules });
    export default application;`,
			"stray.api.ts": `throw new Error("Unregistered file");`,
		});
		const manifest = compileApplication(root);
		expect(manifest.apis).toHaveLength(1);
		expect(manifest.apis[0]).toMatchObject({
			address: "notes.get",
			name: "get",
			exportName: "implementation",
			file: "handlers.ts",
			response: { kind: "string" },
		});
		const generated = generate(root);
		expect(
			readFileSync(join(generated.directory, "~telos/clients.ts"), "utf8"),
		).toContain(
			'get: createModuleClient<typeof import("../../../handlers.ts").implementation>',
		);
		expect(
			readFileSync(join(generated.directory, "~telos/server.ts"), "utf8"),
		).toContain('registerEndpointLoader("notes.get"');
		expect(generate(root).written).toEqual([]);
	});

	it("assigns resources by registration regardless of directory, with web apps registered on the application", () => {
		const root = fixture({
			"composition.ts": `import { defineModule } from "telos/module";
    import { db, token } from "./elsewhere/resources.ts";
    export default defineModule({ name: "notes", endpoints: {}, databases: [db], secrets: [token] });`,
			"elsewhere/resources.ts": `import { database } from "telos/database";
    import { secret } from "telos/secret";
    export const db = database("Notes", { migrations: "./migrations" });
    export const token = secret("Token");`,
			"elsewhere/migrations/0001.sql": "select 1;",
			"frontend/ui.ts": `import { webApp } from "telos/web";
    export const ui = webApp("Ui", { local: { command: ["bun", "dev"], port: 3000 } });`,
			"telos.app.ts": `import { defineApplication } from "telos/app";
    import module from "./composition.ts";
    import { ui } from "./frontend/ui.ts";
    export default defineApplication({ name: "example", modules: [module], webApps: [ui] });`,
		});
		const manifest = compileApplication(root);
		expect(manifest.databases[0]).toMatchObject({
			module: "notes",
			migrations: "elsewhere/migrations",
		});
		expect(manifest.webApps[0]).toMatchObject({
			name: "Ui",
			directory: "frontend",
			api: "/api",
		});
		expect(buildCatalog(root, manifest).modules[0]).toMatchObject({
			databases: ["Notes"],
			secrets: ["Token"],
		});
	});

	it("supports default-exported endpoints", () => {
		const root = fixture({
			"handlers.ts": `import { query } from "telos/api"; export default query({}, async () => "hello");`,
			"composition.ts": `import { defineModule } from "telos/module";
    import operation from "./handlers.ts";
    export default defineModule({ name: "notes", endpoints: { get: operation } });`,
		});
		expect(compileApplication(root).apis[0]?.exportName).toBe("default");
	});

	it.each([
		[
			"misspelled registration",
			{
				"composition.ts": `import { defineModule } from "telos/module"; export default defineModule({ name: "notes", endpoints: {}, databasses: [] });`,
			},
			/Unknown composition field "databasses"/,
		],
		[
			"missing registration",
			{
				"telos.app.ts": `import { defineApplication } from "telos/app"; export default defineApplication({ name: "example" });`,
			},
			/register modules or declare runtimes/,
		],
		[
			"duplicate module",
			{
				"telos.app.ts": `import { defineApplication } from "telos/app"; import module from "./composition.ts"; export default defineApplication({ name: "example", modules: [module, module] });`,
			},
			/Duplicate module/,
		],
		[
			"duplicate endpoint ownership",
			{
				"composition.ts": `import { defineModule } from "telos/module"; import { implementation } from "./handlers.ts"; export default defineModule({ name: "notes", endpoints: { get: implementation, also: implementation } });`,
			},
			/registered more than once/,
		],
		[
			"dynamic composition",
			{
				"composition.ts": `import { defineModule } from "telos/module"; export default defineModule({ name: "notes", endpoints: Object.fromEntries([]) });`,
			},
			/static object literal/,
		],
		[
			"spread composition",
			{
				"composition.ts": `import { defineModule } from "telos/module"; const endpoints = {}; export default defineModule({ name: "notes", endpoints: { ...endpoints } });`,
			},
			/spreads and computed keys/,
		],
		[
			"cyclic reference",
			{
				"composition.ts": `import { defineModule } from "telos/module"; const a = b; const b = a; export default defineModule({ name: "notes", endpoints: a });`,
			},
			/Cyclic composition reference/,
		],
		[
			"unexported endpoint",
			{
				"composition.ts": `import { defineModule } from "telos/module"; import { query } from "telos/api"; const operation = query({}, async () => "hello"); export default defineModule({ name: "notes", endpoints: { get: operation } });`,
			},
			/must be exported/,
		],
		[
			"unrelated factory",
			{
				"handlers.ts": `const query = (...args: unknown[]) => args; export const implementation = query({}, async () => "hello");`,
			},
			/Expected Telos query/,
		],
		[
			"unresolved reference",
			{
				"composition.ts": `import { defineModule } from "telos/module"; export default defineModule({ name: "notes", endpoints: { missing } });`,
			},
			/Cannot resolve composition reference/,
		],
		[
			"duplicate route",
			{
				"handlers.ts": `import { query } from "telos/api"; export const implementation = query({ http: { method: "GET", path: "/same" } }, async () => "a"); export const second = query({ http: { method: "GET", path: "/same" } }, async () => "b");`,
				"composition.ts": `import { defineModule } from "telos/module"; import { implementation, second } from "./handlers.ts"; export default defineModule({ name: "notes", endpoints: { get: implementation, second } });`,
			},
			/Route GET \/same/,
		],
	] satisfies [string, Record<string, string>, RegExp][])(
		"rejects %s",
		(_name, files, error) => {
			expect(() => compileApplication(fixture(files))).toThrow(error);
		},
	);
});

function errors(root: string) {
	try {
		compileApplication(root);
	} catch (error) {
		expect(error).toBeInstanceOf(CompilationError);
		return (error as CompilationError).diagnostics;
	}
	throw new Error("Expected compilation to fail");
}

describe("resource registration validation", () => {
	it("finds resources through aliased helpers and cyclic imports without including unused exports", () => {
		const root = fixture({
			"handlers.ts": `import { query } from "telos/api";
    import { read as helper } from "./barrel.ts";
    export const implementation = query({}, async () => helper());`,
			"barrel.ts": `export { read } from "./helper.ts";`,
			"helper.ts": `import * as resources from "./resources.ts";
    import { roundTrip } from "./cycle.ts";
    export function read(): string { return roundTrip(resources.token()); }`,
			"cycle.ts": `import { read } from "./helper.ts";
    export function roundTrip(value: string): string { return value || read(); }`,
			"resources.ts": `import { secret as declareSecret } from "telos/secret";
    export const token = declareSecret("Token");
    export const unused = declareSecret("Unused");`,
		});
		const missing = errors(root).filter(
			(item) => item.code === "TELOS_RESOURCE_UNREGISTERED",
		);
		expect(missing).toHaveLength(1);
		expect(missing[0]).toMatchObject({
			file: "resources.ts",
			line: 2,
			message: expect.stringContaining('secret "Token"'),
			suggestion: expect.stringContaining("secrets array"),
		});
	});

	it("checks dependencies of registered resources, including dynamic port adapters", () => {
		const root = fixture({
			"composition.ts": `import { defineModule } from "telos/module";
    import { notifier } from "./port.ts";
    export default defineModule({ name: "notes", endpoints: {}, secrets: [], ports: [notifier] });`,
			"port.ts": `import { port } from "telos/port";
    export const notifier = port("Notifier", { default: async () => new (await import("./adapter.ts")).Notifier() });`,
			"adapter.ts": `import { token } from "./resources.ts";
    export class Notifier { async send() { return token(); } }`,
			"resources.ts": `import { secret } from "telos/secret"; export const token = secret("Token");`,
		});
		expect(errors(root)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: "TELOS_RESOURCE_UNREGISTERED",
					message: expect.stringContaining("port Notifier"),
				}),
			]),
		);
	});

	it("checks reader and database registrations and accepts an explicitly owned cross-module resource", () => {
		const root = fixture({
			"handlers.ts": `import { query } from "telos/api";
    import { read } from "./resources.ts";
    export const implementation = query({}, async () => read());`,
			"resources.ts": `import { database } from "telos/database"; import { reader } from "telos/reader";
    export const db = database("Data", { migrations: "./migrations" });
    export const read = reader("Read", db, async () => "hello");`,
		});
		expect(
			errors(root)
				.filter((item) => item.code === "TELOS_RESOURCE_UNREGISTERED")
				.map((item) => item.message),
		).toEqual(
			expect.arrayContaining([
				expect.stringContaining('database "Data"'),
				expect.stringContaining('reader "Read"'),
			]),
		);
		writeFileSync(
			join(root, "composition.ts"),
			`import { defineModule } from "telos/module";
   import { implementation } from "./handlers.ts"; import { read, db } from "./resources.ts";
   export const data = defineModule({ name: "data", endpoints: {}, databases: [db], readers: [read] });
   export default defineModule({ name: "notes", discover: false, endpoints: { get: implementation } });`,
		);
		writeFileSync(
			join(root, "telos.app.ts"),
			`import { defineApplication } from "telos/app"; import notes, { data } from "./composition.ts";
   export default defineApplication({ name: "example", modules: [notes, data] });`,
		);
		expect(compileApplication(root).databases[0]?.module).toBe("data");
	}, 15000);
});

describe("route validation", () => {
	it("rejects equivalent parameterized paths while allowing distinct methods and static paths", () => {
		const root = fixture({
			"handlers.ts": `import { query } from "telos/api";
    export const implementation = query({ http: { method: "GET", path: "/notes/:id" } }, async (input: { id: string }) => input.id);
    export const second = query({ http: { method: "GET", path: "/notes/:slug" } }, async (input: { slug: string }) => input.slug);`,
			"composition.ts": `import { defineModule } from "telos/module"; import { implementation, second } from "./handlers.ts";
    export default defineModule({ name: "notes", endpoints: { get: implementation, other: second } });`,
		});
		expect(errors(root)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: "TELOS_ROUTE_CONFLICT",
					file: "handlers.ts",
					message: expect.stringContaining("notes.get"),
				}),
			]),
		);
		const file = join(root, "handlers.ts");
		const content = readFileSync(file, "utf8");
		writeFileSync(
			file,
			content.replace(
				'method: "GET", path: "/notes/:slug"',
				'method: "POST", path: "/notes/:slug"',
			),
		);
		expect(compileApplication(root).apis).toHaveLength(2);
		writeFileSync(file, content.replace("/notes/:slug", "/notes/latest"));
		expect(compileApplication(root).apis).toHaveLength(2);
	});

	it("reports missing and optional path fields across endpoints in one compile", () => {
		const root = fixture({
			"handlers.ts": `import { query } from "telos/api";
    export const implementation = query({ http: { method: "GET", path: "/notes/:id" } }, async () => "hello");
    export const second = query({ http: { method: "GET", path: "/other/:slug" } }, async (input: { slug?: string }) => input.slug ?? "hello");`,
			"composition.ts": `import { defineModule } from "telos/module"; import { implementation, second } from "./handlers.ts";
    export default defineModule({ name: "notes", endpoints: { get: implementation, other: second } });`,
		});
		const diagnostics = errors(root).filter(
			(item) => item.code === "TELOS_CONTRACT",
		);
		expect(diagnostics.map((item) => item.message)).toEqual(
			expect.arrayContaining([
				expect.stringContaining('path param "id" is not a request field'),
				expect.stringContaining('path param "slug" cannot be optional'),
			]),
		);
		expect(diagnostics).toHaveLength(2);
	});
});

describe("compiler diagnostics", () => {
	it("reports independent TypeScript errors with source locations and preserves previous generated output", () => {
		const root = fixture({});
		generate(root);
		const output = join(root, ".telos/gen/manifest.json");
		const before = readFileSync(output, "utf8");
		writeFileSync(
			join(root, "handlers.ts"),
			`import { query } from "telos/api";
   const first: string = 123;
   const second: number = "wrong";
   export const implementation = query({}, async () => first + second);`,
		);
		expect(() => generate(root)).toThrow(CompilationError);
		const diagnostics = errors(root).filter((item) => item.code === "TS2322");
		expect(diagnostics.map((item) => item.line)).toEqual([2, 3]);
		expect(
			diagnostics.every((item) => item.file === "handlers.ts" && item.column),
		).toBe(true);
		expect(readFileSync(output, "utf8")).toBe(before);
	});

	it("bootstraps inferred module calls without generated files and rejects invalid client calls despite stale output", () => {
		const root = fixture({
			"handlers.ts": `import { query } from "telos/api";
    import { notes } from "~telos/clients";
    export const implementation = query({}, async () => notes.lookup({ id: "one" }));
    export const lookup = query({}, async (input: { id: string }) => ({ value: input.id }));`,
			"composition.ts": `import { defineModule } from "telos/module"; import { implementation, lookup } from "./handlers.ts";
    export default defineModule({ name: "notes", endpoints: { get: implementation, lookup } });`,
		});
		const cold = compileApplication(root);
		expect(
			cold.apis.find((entry) => entry.name === "get")?.response,
		).toMatchObject({
			kind: "object",
			properties: { value: { schema: { kind: "string" } } },
		});
		generate(root);
		expect(compileApplication(root)).toEqual(cold);
		const path = join(root, "handlers.ts");
		writeFileSync(
			path,
			readFileSync(path, "utf8").replace('id: "one"', "id: 123"),
		);
		expect(errors(root)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: "TS2322", file: "handlers.ts" }),
			]),
		);
	});

	it("reports invalid compiler options instead of ignoring tsconfig parse errors", () => {
		const root = fixture({
			"tsconfig.json": JSON.stringify({
				compilerOptions: { target: "not-a-target" },
			}),
		});
		expect(errors(root)).toEqual(
			expect.arrayContaining([expect.objectContaining({ code: "TS6046" })]),
		);
	});
});

describe("architecture without filename rules", () => {
	it("grants access to a registered reader, not its file or sibling helpers", () => {
		const root = fixture({
			"tsconfig.json": JSON.stringify({
				extends: "../../../../tsconfig.base.json",
				compilerOptions: { jsx: "preserve" },
			}),
			"handlers.ts": `import { query } from "telos/api"; import { read } from "./anything.tsx";
    export const implementation = query({}, async () => read());`,
			"anything.tsx": `import { database } from "telos/database"; import { reader } from "telos/reader"; import { sql } from "drizzle-orm";
    export const db = database("Data", { migrations: "./migrations" });
    export function raw() { return String(sql\`select 1\`); }
    export const read = reader("Read", db, async () => raw());`,
			"composition.ts": `import { defineModule } from "telos/module"; import { implementation } from "./handlers.ts"; import { db, read } from "./anything.tsx";
    export default defineModule({ name: "notes", endpoints: { get: implementation }, databases: [db], readers: [read] });`,
			"domain/unreachable.test.ts": `import { sql } from "drizzle-orm"; export const ignored = sql\`1\`;`,
		});
		expect(compileApplication(root).readers[0]?.name).toBe("Read");
		writeFileSync(
			join(root, "handlers.ts"),
			`import { query } from "telos/api"; import { raw } from "./anything.tsx";
   export const implementation = query({}, async () => raw());`,
		);
		expect(errors(root)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: "TELOS_FEATURE_IMPORT",
					file: "anything.tsx",
				}),
			]),
		);
	}, 15000);

	it.each(["helper.reader.ts", "helper.test.ts", "helper.mts"])(
		"checks endpoint helpers named %s",
		(file) => {
			const root = fixture({
				"handlers.ts": `import { query } from "telos/api"; import { read } from "./${file}";
    export const implementation = query({}, async () => read());`,
				[file]: `import { sql } from "drizzle-orm"; export function read() { return String(sql\`1\`); }`,
			});
			expect(errors(root)).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ code: "TELOS_FEATURE_IMPORT", file }),
				]),
			);
		},
	);

	it("recognizes schema values from database registration regardless of their filename", () => {
		const root = fixture({
			"storage.ts": `import { database } from "telos/database"; import { entity } from "./ordinary.ts";
    export const db = database("Data", { migrations: "./migrations", schema: { entity } });`,
			"ordinary.ts": `export const entity = { name: "entity" };`,
			"handlers.ts": `import { query } from "telos/api"; import { entity } from "./ordinary.ts";
    export const implementation = query({}, async () => entity.name);`,
			"composition.ts": `import { defineModule } from "telos/module"; import { implementation } from "./handlers.ts"; import { db } from "./storage.ts";
    export default defineModule({ name: "notes", endpoints: { get: implementation }, databases: [db] });`,
		});
		expect(errors(root)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: "TELOS_FEATURE_IMPORT",
					message: expect.stringContaining("schema value"),
				}),
			]),
		);
	});

	it("checks dynamic imports through barrel exports", () => {
		const root = fixture({
			"handlers.ts": `import { query } from "telos/api";
    export const implementation = query({}, async (): Promise<string> => (await import("./barrel.ts")).read());`,
			"barrel.ts": `export { read } from "./helper.ts";`,
			"helper.ts": `import { sql } from "drizzle-orm"; export function read() { return String(sql\`1\`); }`,
		});
		expect(errors(root)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: "TELOS_FEATURE_IMPORT",
					file: "helper.ts",
				}),
			]),
		);
	});

	it("uses ordinary domain helpers without registration while retaining endpoint checks", () => {
		const root = fixture({
			"handlers.ts": `import { query } from "telos/api"; import { allowed } from "./domain/rules.mts";
    export const implementation = query({}, async (): Promise<string> => allowed());`,
			"domain/rules.mts": `export async function allowed(): Promise<string> { return (await import("../helper.ts")).allowed(); }`,
			"helper.ts": `import { randomUUID } from "node:crypto"; export const allowed = () => randomUUID();`,
			"domain/unused.ts": `import { sql } from "drizzle-orm"; export const x = sql\`1\`;`,
		});
		expect(compileApplication(root).modules[0]).not.toHaveProperty("domain");
		writeFileSync(
			join(root, "helper.ts"),
			`export async function allowed() { const { sql } = await import("drizzle-orm"); return String(sql\`1\`); }`,
		);
		expect(errors(root)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: "TELOS_FEATURE_IMPORT",
					file: "helper.ts",
				}),
			]),
		);
	});

	it("uses a root-relative web directory independently of the declaration's location", () => {
		const root = fixture({
			"settings.ts": `import { webApp } from "telos/web"; export const ui = webApp("Ui", { directory: "./frontend", local: { command: ["bun", "dev"], port: 3000 } });`,
			"telos.app.ts": `import { defineApplication } from "telos/app"; import { ui } from "./settings.ts";
    export default defineApplication({ name: "example", modules: [], webApps: [ui] });`,
		});
		expect(compileApplication(root).webApps[0]?.directory).toBe("frontend");
	});
});

describe("background commands", () => {
	it("generates typed enqueue clients and a framework-owned jobs database", () => {
		const root = fixture({
			"handlers.ts": `import { command } from "telos/api";
   export const implementation = command({ background: { maxAttempts: 3 } }, async (input: { quantity: number }) => input.quantity);`,
		});
		const { manifest, directory } = generate(root);
		expect(manifest.apis[0]?.background).toEqual({ maxAttempts: 3 });
		expect(
			readFileSync(join(directory, "~telos/clients.ts"), "utf8"),
		).toContain(".implementation, true>");
		expect(buildCatalog(root, manifest).databases).toContainEqual(
			expect.objectContaining({ name: "TelosJobs" }),
		);
	});
	it.each([
		["query", "background: {}"],
		["command", 'background: { mode: "invalid" }'],
		[
			"command",
			'background: { mode: "required" }, http: { method: "POST", path: "/required" }',
		],
		["command", "background: { maxAttempts: 0 }"],
	])("rejects invalid background declarations: %s %s", (factory, options) => {
		const root = fixture({
			"handlers.ts": `import { ${factory} } from "telos/api"; export const implementation = ${factory}({ ${options} }, async () => 1);`,
		});
		expect(() => compileApplication(root)).toThrow(/background/);
	});
});

it("generates enqueue-only required clients and rejects direct calls during compilation", () => {
	const root = fixture({
		"tsconfig.json": JSON.stringify({
			extends: "../../../../tsconfig.base.json",
			compilerOptions: { paths: { "~telos/*": ["./.telos/gen/~telos/*"] } },
		}),
		"handlers.ts": `import { command } from "telos/api";
   import { notes } from "~telos/clients";
   export const implementation = command({ background: { mode: "required" } }, async (input: { quantity: number }) => input.quantity);
   export const caller = () => notes.get.enqueue({ quantity: 1 });`,
	});
	const { manifest, directory } = generate(root);
	expect(manifest.apis[0]?.background?.mode).toBe("required");
	expect(readFileSync(join(directory, "~telos/clients.ts"), "utf8")).toContain(
		'.implementation, "required">',
	);
	const file = join(root, "handlers.ts");
	writeFileSync(
		file,
		readFileSync(file, "utf8").replace("notes.get.enqueue(", "notes.get("),
	);
	expect(() => compileApplication(root)).toThrow(
		/not callable|call signatures/,
	);
});

describe("sibling implementation handlers", () => {
	const handlerFiles = {
		"handlers.ts": `import { command } from "telos/api"; import { handle } from "./implementation.ts";
   export const implementation = command({ background: { mode: "required" }, errors: { negative: 422 } }, handle);`,
		"implementation.ts": `import { fail, ok } from "telos/support";
   export async function handle(input: { value: number }) { return input.value < 0 ? fail("negative") : ok(input.value); }`,
	};
	it("infers request, response, and failures from a sibling function without registering it", () => {
		const root = fixture(handlerFiles);
		const manifest = compileApplication(root);
		expect(manifest.apis[0]).toMatchObject({
			request: { kind: "object" },
			response: { kind: "number" },
			errors: { negative: { status: 422 } },
		});
		// Test-only imports are not production roots, even if they invoke the handler directly.
		writeFileSync(
			join(root, "handler.test.ts"),
			'import { handle } from "./implementation.ts"; void handle({ value: 1 });',
		);
		expect(() => compileApplication(root)).not.toThrow();
	});
	it("still enforces data-access boundaries inside extracted handlers", () => {
		const root = fixture({
			...handlerFiles,
			"implementation.ts": handlerFiles["implementation.ts"]
				.replace(
					"import { fail, ok }",
					'import { sql } from "drizzle-orm"; import { fail, ok }',
				)
				.replace(
					"return input.value",
					"void sql`select 1`; return input.value",
				),
		});
		expect(() => compileApplication(root)).toThrow(/TELOS_FEATURE_IMPORT/);
	});
	it.each([
		'import { handle } from "./implementation.ts"; export const run = () => handle({ value: 1 });',
		'import { alias } from "./barrel.ts"; const local = alias; export const run = () => local({ value: 1 });',
		'import * as handlers from "./implementation.ts"; export const run = () => handlers.handle({ value: 1 });',
	])(
		"rejects another endpoint reaching a private handler through helpers: %s",
		(helper) => {
			const root = fixture({
				...handlerFiles,
				"barrel.ts": 'export { handle as alias } from "./implementation.ts";',
				"helper.ts": helper,
				"other.ts": `import { command } from "telos/api"; import { run } from "./helper.ts"; export const other = command({ errors: { negative: 422 } }, async () => run());`,
				"composition.ts": `import { defineModule } from "telos/module"; import { implementation } from "./handlers.ts"; import { other } from "./other.ts";
    export default defineModule({ name: "notes", endpoints: { get: implementation, other } });`,
			});
			expect(() => compileApplication(root)).toThrow(/TELOS_HANDLER_BOUNDARY/);
		},
	);
	it("rejects registering the same implementation as a second endpoint", () => {
		const root = fixture({
			...handlerFiles,
			"other.ts": `import { command } from "telos/api"; import { handle } from "./implementation.ts"; export const other = command({ errors: { negative: 422 } }, handle);`,
			"composition.ts": `import { defineModule } from "telos/module"; import { implementation } from "./handlers.ts"; import { other } from "./other.ts";
    export default defineModule({ name: "notes", endpoints: { get: implementation, other } });`,
		});
		expect(() => compileApplication(root)).toThrow(/also registered/);
	});
	it("allows generated enqueue clients and ordinary shared business helpers", () => {
		const root = fixture({
			...handlerFiles,
			"shared.ts":
				"export const normalize = (value: number) => Math.abs(value);",
			"implementation.ts": handlerFiles["implementation.ts"]
				.replace(
					"import { fail, ok }",
					'import { normalize } from "./shared.ts"; import { fail, ok }',
				)
				.replace("ok(input.value)", "ok(normalize(input.value))"),
			"tsconfig.json": JSON.stringify({
				extends: "../../../../tsconfig.base.json",
				compilerOptions: { paths: { "~telos/*": ["./.telos/gen/~telos/*"] } },
			}),
			"other.ts": `import { command } from "telos/api"; import { notes } from "~telos/clients"; import { normalize } from "./shared.ts"; export const other = command({}, async (): Promise<{ id: string; operation: string }> => notes.get.enqueue({ value: normalize(1) }));`,
			"composition.ts": `import { defineModule } from "telos/module"; import { implementation } from "./handlers.ts"; import { other } from "./other.ts";
    export default defineModule({ name: "notes", endpoints: { get: implementation, other } });`,
		});
		expect(() => compileApplication(root)).not.toThrow();
	});
});

describe("query write restrictions", () => {
	const resources = `import { pgTable, integer } from "drizzle-orm/pg-core";
 import { database } from "telos/database"; import { repository } from "telos/repository";
 export const rows = pgTable("rows", { id: integer("id").primaryKey() });
 export const db = database("Data", { migrations: "./migrations", schema: { rows } });
 export const repo = repository("Rows", { database: db, table: rows, entity: { fromRow: row => row }, methods: ({rows: mapRows, insert, find}) => ({
  read: () => mapRows(db.select().from(rows)),
  findFirst: () => find(1),
  create: () => insert({id: 1}),
  write: () => db.insert(rows).values({ id: 1 }).returning(),
 }) });`;
	const composition = `import { defineModule } from "telos/module"; import { implementation } from "./handlers.ts"; import { db, repo } from "./resources.ts";
 export default defineModule({ name: "notes", endpoints: { get: implementation }, databases: [db], repositories: [repo] });`;
	it.each([
		"repo.insert({ id: 1 })",
		"repo.update(1, { id: 2 })",
		"repo.delete(1)",
		"repo.write()",
		"repo.create()",
	])("rejects repository effects from query handlers: %s", (expression) => {
		const root = fixture({
			"resources.ts": resources,
			"composition.ts": composition,
			"handlers.ts": `import { query } from "telos/api"; import { repo } from "./resources.ts";
    export const implementation = query({}, async () => { await ${expression}; return 1; });`,
		});
		expect(() => compileApplication(root)).toThrow(/TELOS_QUERY_WRITE/);
	});
	it("allows a custom read method even though the repository also has writes", () => {
		const root = fixture({
			"resources.ts": resources,
			"composition.ts": composition,
			"handlers.ts": `import { query } from "telos/api"; import { repo } from "./resources.ts";
    export const implementation = query({}, async () => { await repo.read(); await repo.findFirst(); await repo.find(1); return 1; });`,
		});
		expect(() => compileApplication(root)).not.toThrow();
	});
	it.each(["notes.change()", "notes.change.enqueue()"])(
		"rejects generated command calls: %s",
		(expression) => {
			const root = fixture({
				"tsconfig.json": JSON.stringify({
					extends: "../../../../tsconfig.base.json",
					compilerOptions: { paths: { "~telos/*": ["./.telos/gen/~telos/*"] } },
				}),
				"handlers.ts": `import { query, command } from "telos/api"; import { notes } from "~telos/clients";
    export const change = command({ background: {} }, async () => 1);
    export const implementation = query({}, async (): Promise<number> => { await ${expression}; return 1; });`,
				"composition.ts": `import { defineModule } from "telos/module"; import { implementation, change } from "./handlers.ts";
    export default defineModule({ name: "notes", endpoints: { get: implementation, change } });`,
			});
			expect(() => compileApplication(root)).toThrow(/TELOS_QUERY_WRITE/);
		},
	);
});

describe("runtimes", () => {
	const two = (runtimes: string) => ({
		"telos.app.ts": `import { defineApplication } from "telos/app";
   import notes from "./composition.ts";
   import stats from "./stats.ts";
   export default defineApplication({ name: "example", modules: [notes, stats]${runtimes} });`,
		"stats.ts": `import { defineModule } from "telos/module";
   import { query, rawHttp } from "telos/api";
   import { notes } from "~telos/clients";
   export const count = query({ http: { method: "GET", path: "/count" } }, async () => (await notes.get({ id: "a" })).id);
   export const upload = rawHttp({ http: { method: "POST", path: "/upload" } }, async (_request: Request) => new Response("ok"));
   export default defineModule({ name: "stats", endpoints: { count, upload } });`,
	});

	it("holds every module in one runtime named application unless the application says otherwise", () => {
		const root = fixture(two(""));
		const manifest = compileApplication(root);
		expect(manifest.runtimes).toEqual([
			{ name: "application", modules: ["notes", "stats"] },
		]);
		expect(buildCatalog(root, manifest).layout.kind).toBe("monolith");
		expect(Object.keys(generate(root).manifest.runtimes)).toHaveLength(1);
		expect(
			readFileSync(join(root, ".telos/gen/runtimes/application.ts"), "utf8"),
		).toContain("~telos/server.ts");
	});

	it("gives each named runtime its own entry, with other runtimes' endpoints known by contract only", () => {
		const root = fixture(
			two(", runtimes: { api: [notes], reporting: [stats] }"),
		);
		const { manifest } = generate(root);
		expect(manifest.runtimes).toEqual([
			{ name: "api", modules: ["notes"] },
			{ name: "reporting", modules: ["stats"] },
		]);
		expect(buildCatalog(root, manifest).layout).toEqual({
			kind: "split",
			runtimes: manifest.runtimes,
		});
		const read = (file: string) =>
			readFileSync(join(root, ".telos/gen/runtimes", file), "utf8");
		// The first runtime runs notes and only knows where stats lives.
		expect(read("api.server.ts")).toContain(
			'registerEndpointLoader("notes.get"',
		);
		expect(read("api.server.ts")).toContain(
			'registerRemoteEndpoint("stats.count", "reporting"',
		);
		expect(read("api.server.ts")).not.toContain("stats.ts");
		expect(read("reporting.server.ts")).toContain(
			'registerRemoteEndpoint("notes.get", "api"',
		);
		// A raw endpoint handles the request itself: only its own runtime serves or knows it.
		expect(read("api.server.ts")).not.toContain("stats.upload");
		expect(read("api.http.ts")).not.toContain("/upload");
		expect(read("api.http.ts")).toContain("/count");
		expect(read("reporting.http.ts")).toContain("/upload");
		expect(read("api.ts")).toContain("./api.server.ts");
	});

	it("rejects a module in two runtimes, a module in none, an unregistered module, and an empty runtime", () => {
		const problems = (runtimes: string, inferModules = false): string => {
			try {
				const files = two(`, runtimes: ${runtimes}`);
				if (inferModules)
					files["telos.app.ts"] = files["telos.app.ts"].replace(
						"modules: [notes, stats], ",
						"",
					);
				compileApplication(fixture(files));
			} catch (error) {
				return (error as Error).message;
			}
			return "";
		};
		expect(problems("{ a: [notes, stats], b: [stats] }")).toContain(
			'Module "stats" is in runtime "a" and "b"',
		);
		expect(problems("{ a: [notes], b: [notes] }", true)).toContain(
			'Module "notes" is in runtime "a" and "b"',
		);
		expect(problems("{ a: [notes] }")).toContain(
			"Every module needs a runtime; none holds stats.",
		);
		expect(problems("{ a: [notes, stats], b: [] }")).toContain(
			'Runtime "b" holds no modules.',
		);
		expect(problems("{ Api: [notes, stats] }")).toContain(
			'Runtime name "Api" must be lowercase kebab-case.',
		);
	});
});

describe("bucket and cache declarations", () => {
	it("registers resources in the manifest and catalog and scopes each runtime to its own declarations", () => {
		const root = fixture({
			"telos.app.ts": `import { defineApplication } from "telos/app";
import { assets, catalog } from "./composition.ts";
export default defineApplication({ name: "example", modules: [assets, catalog], runtimes: { files: [assets], catalog: [catalog] } });`,
			"composition.ts": `import { defineModule } from "telos/module";
import { uploads, products } from "./resources.ts";
export const assets = defineModule({ name: "assets", discover: false, endpoints: {}, buckets: [uploads] });
export const catalog = defineModule({ name: "catalog", discover: false, endpoints: {}, caches: [products] });`,
			"resources.ts": `import { bucket as privateBucket } from "telos/bucket";
import { cache } from "telos/cache";
export const uploads = privateBucket("Uploads");
export const products = cache("Products");`,
		});
		const { manifest, directory } = generate(root);
		expect(manifest.buckets).toMatchObject([
			{ name: "Uploads", module: "assets", exportName: "uploads" },
		]);
		expect(manifest.caches).toMatchObject([
			{ name: "Products", module: "catalog", exportName: "products" },
		]);
		expect(buildCatalog(root, manifest)).toMatchObject({
			buckets: ["Uploads"],
			caches: ["Products"],
			modules: [
				{ name: "assets", buckets: ["Uploads"] },
				{ name: "catalog", caches: ["Products"] },
			],
		});
		const files = readFileSync(join(directory, "runtimes/files.ts"), "utf8");
		const catalog = readFileSync(
			join(directory, "runtimes/catalog.ts"),
			"utf8",
		);
		expect(files).toContain('"buckets":[{"name":"Uploads"}]');
		expect(files).not.toContain("Products");
		expect(catalog).toContain('"caches":[{"name":"Products"}]');
		expect(catalog).not.toContain("Uploads");
	});

	it("rejects an unregistered cache referenced by an endpoint", () => {
		const root = fixture({
			"handlers.ts": `import { query } from "telos/api";
import { cache } from "telos/cache";
export const products = cache("Products");
export const implementation = query({}, async () => ({ cached: await products.get("product") ?? null }));`,
		});
		expect(() => compileApplication(root)).toThrow(/not registered/u);
	});

	it.each([
		['uploads.put("key", new Uint8Array())', "bucket.put"],
		['products.set("key", "value", { ttlSeconds: 1 })', "cache.set"],
	])("rejects resource writes from queries: %s", (expression, method) => {
		const root = fixture({
			"composition.ts": `import { defineModule } from "telos/module";
import { implementation, uploads, products } from "./handlers.ts";
export default defineModule({ name: "notes", endpoints: { get: implementation }, buckets: [uploads], caches: [products] });`,
			"handlers.ts": `import { query } from "telos/api";
import { bucket } from "telos/bucket";
import { cache } from "telos/cache";
export const uploads = bucket("Uploads");
export const products = cache("Products");
const write = () => ${expression};
export const implementation = query({}, async () => { await write(); return 1; });`,
		});
		expect(() => compileApplication(root)).toThrow(
			new RegExp(
				`cannot call ${method.replace(".", "\\.")}\\(\\)\\.\\n  Reached through handlers\\.ts:7:\\d+`,
			),
		);
	});
});

describe("coordination declarations", () => {
	const resources = `import { rateLimit, lock } from "telos/coordination";
export const quota = rateLimit("Shared", { limit: 10, windowMs: 1000 });
export const lease = lock("Shared", { leaseMs: 5000 });`;
	const composition = `import { defineModule } from "telos/module";
import { implementation } from "./handlers.ts";
import { quota, lease } from "./resources.ts";
export default defineModule({ name: "notes", endpoints: { get: implementation }, rateLimits: [quota], locks: [lease] });`;
	const handler = (mode: string) => `import { ${mode} } from "telos/api";
import { quota } from "./resources.ts";
export const implementation = ${mode}(async () => quota.forTenant("trusted").consume("key"));`;

	it("keeps both resource kinds distinct and includes the shared database", () => {
		const root = fixture({
			"composition.ts": composition,
			"resources.ts": resources,
			"handlers.ts": handler("command"),
		});
		const manifest = compileApplication(root);
		expect(manifest.rateLimits).toMatchObject([
			{ name: "Shared", module: "notes" },
		]);
		expect(manifest.locks).toMatchObject([{ name: "Shared", module: "notes" }]);
		expect(buildCatalog(root, manifest)).toMatchObject({
			rateLimits: ["Shared"],
			locks: ["Shared"],
			modules: [{ rateLimits: ["Shared"], locks: ["Shared"] }],
			databases: [
				{ name: "TelosCoordination", migrations: ["0000_coordination.sql"] },
			],
		});
	});

	it("diagnoses a tenant-scoped write from a query", () => {
		const root = fixture({
			"composition.ts": composition,
			"resources.ts": resources,
			"handlers.ts": handler("query"),
		});
		expect(errors(root)).toContainEqual(
			expect.objectContaining({ code: "TELOS_QUERY_WRITE" }),
		);
	});

	it("requires coordination handles reachable by operations to be registered", () => {
		const root = fixture({
			"composition.ts": composition
				.replace("rateLimits: [quota], ", "rateLimits: [], ")
				.replace("quota, lease", "lease"),
			"resources.ts": resources,
			"handlers.ts": handler("command"),
		});
		expect(errors(root)).toContainEqual(
			expect.objectContaining({ code: "TELOS_RESOURCE_UNREGISTERED" }),
		);
	});
});

it("compiles module schedules into the catalog and rejects invalid schedules", () => {
	const root = fixture({
		"telos.app.ts": `import { defineApplication } from "telos/app";
import { defineModule } from "telos/module";
import { run } from "./handlers.ts";
import notes from "./composition.ts";
const jobs = defineModule({ name: "worker", endpoints: { run } });
export default defineApplication({ name: "example", modules: [notes, jobs], runtimes: { web: [notes], jobs: [jobs] } });`,
		"handlers.ts": `import { query, command } from "telos/api";
export const run = command({ background: {} }, async (input: { quantity: number }) => input.quantity);
export const read = query({}, async () => true);`,
	});
	const path = join(root, "composition.ts");
	const writeSchedule = (options: string) =>
		writeFileSync(
			path,
			`import { defineModule } from "telos/module";
import { schedule as timer } from "telos/schedules";
import { run, read } from "./handlers.ts";
const periodic = timer("periodic", { ${options} });
export default defineModule({ name: "notes", endpoints: { read }, schedules: [periodic] });`,
		);
	writeSchedule(
		'command: run, every: "15 minutes", input: { quantity: -2 }, environments: { dev: false, staging: { every: "2 hours" } }',
	);
	const manifest = compileApplication(root);
	expect(manifest.schedules).toMatchObject([
		{
			id: "notes.periodic",
			operation: "worker.run",
			everyMs: 900_000,
			input: { quantity: -2 },
			environments: { dev: false, staging: { everyMs: 7_200_000 } },
		},
	]);
	expect(buildCatalog(root, manifest).modules[0]?.schedules).toEqual(
		manifest.schedules,
	);
	writeSchedule('command: run, everyMs: 60000, input: { quantity: "bad" }');
	expect(() => compileApplication(root)).toThrow(/Invalid schedule input/u);
	writeSchedule("command: read, everyMs: 60000");
	expect(() => compileApplication(root)).toThrow(
		/background command registered/u,
	);
	writeSchedule('command: run, cron: "99 * * * *", input: { quantity: 1 }');
	expect(() => compileApplication(root)).toThrow(/Invalid cron field/u);
});

it("discovers direct Telos exports under the registered module's directory", () => {
	const declaration =
		'import { query as operation } from "telos/api";\nexport const lookup = operation({}, async () => "ok");';
	const root = fixture({
		"composition.ts":
			'import { defineModule } from "telos/module"; export default defineModule({ name: "notes", endpoints: "./operations" });',
		"operations/nested/search.ts": declaration,
		"operations/index.ts":
			'export { lookup as alias } from "./nested/search.ts";',
		"operations/sample.test.ts": declaration,
		"operations/unrelated.ts":
			"function query() { return 42; } export const lookup = query();",
		"outside.ts": declaration,
	});
	expect(
		compileApplication(root).apis.map(({ address, file, expose }) => ({
			address,
			file,
			expose,
		})),
	).toEqual([
		{
			address: "notes.lookup",
			file: "operations/nested/search.ts",
			expose: false,
		},
	]);
	writeFileSync(join(root, "operations/second.ts"), declaration);
	expect(() => compileApplication(root)).toThrow(
		/operations\/second\.ts:2:.*Duplicate endpoint "notes.lookup".*operations\/nested\/search\.ts:2/u,
	);
});

it("assigns discovered declarations to the nearest registered module and honors category overrides", () => {
	const root = fixture({
		"telos.app.ts": `import { defineApplication } from "telos/app";
import parent from "./shop/module.ts";
import child from "./shop/reports/module.ts";
export default defineApplication({name: "example", modules: [parent, child]});`,
		"shop/module.ts":
			'import {defineModule} from "telos/module"; export default defineModule({name: "shop", secrets: []});',
		"shop/inventory.ts": `import {command} from "telos/api"; import {schedule} from "telos/schedules";
import {secret} from "telos/secret";
export const ignored = secret("Unused");
export const refresh = command({ background: {}}, async () => true);
export const hourly = schedule("hourly", {command: refresh, every: "1 hour"});`,
		"shop/reports/module.ts":
			'import {defineModule} from "telos/module"; export default defineModule({name: "reports"});',
		"shop/reports/resources.ts":
			'import {secret} from "telos/secret"; export const token = secret("ReportToken");',
	});
	const manifest = compileApplication(root);
	expect(manifest.apis.map((api) => api.address)).toEqual(["shop.refresh"]);
	expect(manifest.secrets).toMatchObject([
		{ name: "ReportToken", module: "reports" },
	]);
	expect(manifest.schedules).toMatchObject([
		{ id: "shop.hourly", operation: "shop.refresh" },
	]);
});

it("requires unambiguous ownership for modules that share a directory", () => {
	const root = fixture({
		"composition.ts": `import {defineModule} from "telos/module"; export const a = defineModule({name: "a"}); export const b = defineModule({name: "b"});`,
		"telos.app.ts": `import {defineApplication} from "telos/app"; import {a,b} from "./composition.ts"; export default defineApplication({name: "example", modules:[a,b]});`,
		"a/resources.ts":
			'import {secret} from "telos/secret"; export const token = secret("Token");',
	});
	expect(() => compileApplication(root)).toThrow(/Ambiguous owner/u);
	writeFileSync(
		join(root, "composition.ts"),
		`import {defineModule} from "telos/module"; export const a = defineModule({name:"a", discover:"./a"}); export const b = defineModule({name:"b", discover:false});`,
	);
	expect(compileApplication(root).secrets).toMatchObject([
		{ module: "a", name: "Token" },
	]);
});

it("discovers operation policies and describes the receiving runtime's quota in OpenAPI", () => {
	const root = fixture({
		"composition.ts": `import { defineModule } from "telos/module";
export default defineModule({ name: "notes" });`,
		"handlers.ts": `import { query } from "telos/api";
import { cache } from "telos/cache";
import { rateLimit } from "telos/coordination";
export const data = cache("Data");
export const quota = rateLimit("Quota", { limit: 5, windowMs: 5000 });
export const get = query({
  http: { method: "GET", path: "/get" },
  cache: { store: data, ttlSeconds: 30, scope: "public" },
  rateLimit: { limiter: quota, scope: async () => "verified" },
}, async () => 1);`,
	});
	const { manifest } = generate(root);
	expect(manifest.apis[0]).toMatchObject({
		cache: { store: "Data", ttlSeconds: 30, scope: "public" },
		rateLimit: { limiter: "Quota", scope: "scoped" },
	});
	expect(
		readFileSync(join(root, ".telos/gen/~telos/openapi.ts"), "utf8"),
	).toContain("Retry-After");
});

it("checks query effects in policy scope callbacks", () => {
	const root = fixture({
		"composition.ts": `import { defineModule } from "telos/module";
export default defineModule({name: "notes"});`,
		"handlers.ts": `import { query } from "telos/api";
import { cache } from "telos/cache";
export const store = cache("Store");
export const get = query({cache: {store, ttlSeconds: 5, scope: async () => {
	await store.delete("forbidden");
	return "verified";
}}}, async () => 1);`,
	});
	expect(errors(root)).toContainEqual(
		expect.objectContaining({ code: "TELOS_QUERY_WRITE" }),
	);
});
