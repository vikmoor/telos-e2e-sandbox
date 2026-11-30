import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { compileApplication } from "./compile.ts";
import { openApiDocument } from "./openapi.ts";

const fixture = (name: string) =>
	resolve(import.meta.dirname, "../fixtures", name);
const exampleRoot = resolve(import.meta.dirname, "../../../examples/notes");

describe("Outcome contracts", () => {
	const manifest = compileApplication(exampleRoot);

	it("takes the response schema from the ok variant and records the errors table", () => {
		const update = manifest.apis.find((api) => api.address === "notes.update");
		expect(update?.response?.kind).toBe("object");
		expect(update?.errors).toEqual({
			noteNotFound: { status: 404 },
			titleRequired: { status: 422 },
		});
		const remove = manifest.apis.find((api) => api.address === "notes.remove");
		expect(remove?.response).toBeUndefined();
		expect(remove?.errors).toEqual({ noteNotFound: { status: 404 } });
		const list = manifest.apis.find((api) => api.address === "notes.list");
		expect(list?.errors).toBeUndefined();
	});

	it("lists error responses per status in OpenAPI", () => {
		const document = openApiDocument(manifest) as {
			paths: Record<
				string,
				Record<string, { responses: Record<string, { description: string }> }>
			>;
		};
		const patch = document.paths["/notes/{id}"]?.patch?.responses ?? {};
		expect(Object.keys(patch).sort()).toEqual(["200", "404", "422"]);
		expect(patch["422"]?.description).toBe("titleRequired");
	});

	it("rejects a fail kind missing from the errors table", () => {
		expect(() => compileApplication(fixture("missing-error-entry"))).toThrow(
			/svc\.x returns fail kind\(s\) "b" that are not in its errors table/u,
		);
	});

	it("rejects an errors entry the handler never returns", () => {
		expect(() => compileApplication(fixture("unused-error-entry"))).toThrow(
			/svc\.x declares error kind\(s\) "b" that the handler never returns/u,
		);
	});

	it("rejects an errors table on a handler that returns a plain value", () => {
		expect(() => compileApplication(fixture("plain-with-errors"))).toThrow(
			/svc\.x declares errors but its handler does not return an Outcome/u,
		);
	});
});

describe("endpoint dependencies through domain helpers", () => {
	it("rejects direct data access in a domain helper reached by an endpoint", () => {
		expect(() => compileApplication(fixture("impure-domain"))).toThrow(
			/API svc\.x reaches Drizzle directly/u,
		);
	});
});

describe("feature purity", () => {
	it("rejects a use case that imports Drizzle directly", () => {
		expect(() => compileApplication(fixture("impure-feature"))).toThrow(
			/API svc\.x reaches Drizzle directly/u,
		);
	});
});

describe("feature purity through path aliases", () => {
	it("resolves aliases before applying the rule", () => {
		expect(() => compileApplication(fixture("aliased-schema-import"))).toThrow(
			/API svc\.x reaches Drizzle directly/u,
		);
	});
});
