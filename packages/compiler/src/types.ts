import type { WireSchema } from "telos/internal/wire";

/** Render a wire schema as a TypeScript type, for generated clients that must not import server code. */
export function tsTypeOf(schema: WireSchema): string {
	switch (schema.kind) {
		case "json":
			return "unknown";
		case "null":
			return "null";
		case "string":
		case "number":
		case "boolean":
			return schema.kind;
		case "literal":
			return JSON.stringify(schema.value);
		case "array":
			return `readonly (${tsTypeOf(schema.items)})[]`;
		case "record":
			return `Readonly<Record<string, ${tsTypeOf(schema.values)}>>`;
		case "object": {
			const entries = Object.entries(schema.properties).map(
				([name, property]) =>
					`readonly ${JSON.stringify(name)}${property.optional ? "?" : ""}: ${tsTypeOf(property.schema)}`,
			);
			return entries.length === 0
				? "Record<never, never>"
				: `{ ${entries.join("; ")} }`;
		}
		case "union":
			return schema.variants
				.map((variant) => `(${tsTypeOf(variant)})`)
				.join(" | ");
	}
}
