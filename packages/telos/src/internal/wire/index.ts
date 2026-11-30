/**
 * Wire schemas describe the JSON shape of API requests and responses. The
 * compiler derives them from TypeScript types; the runtime validates and
 * coerces against them. Keep this module dependency-free.
 */
export type WireSchema =
	| { readonly kind: "json" }
	| { readonly kind: "null" }
	| { readonly kind: "string" }
	| { readonly kind: "number" }
	| { readonly kind: "boolean" }
	| { readonly kind: "literal"; readonly value: string | number | boolean }
	| { readonly kind: "array"; readonly items: WireSchema }
	| { readonly kind: "record"; readonly values: WireSchema }
	| {
			readonly kind: "object";
			readonly properties: Readonly<
				Record<
					string,
					{ readonly schema: WireSchema; readonly optional: boolean }
				>
			>;
	  }
	| { readonly kind: "union"; readonly variants: readonly WireSchema[] };

export type WireIssue = { readonly path: string; readonly message: string };

/** Deterministic JSON with sorted object keys, used for fingerprints. */
export function canonicalJson(value: unknown): string {
	return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortKeys);
	if (value && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, item]) => item !== undefined)
			.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
		return Object.fromEntries(
			entries.map(([key, item]) => [key, sortKeys(item)]),
		);
	}
	return value;
}

/** Validate a decoded JSON value against a schema. Returns issues; empty means valid. */
export function validateWire(
	schema: WireSchema,
	value: unknown,
	path = "$",
): readonly WireIssue[] {
	switch (schema.kind) {
		case "json":
			return [];
		case "null":
			return value === null ? [] : [issue(path, "expected null")];
		case "string":
			return typeof value === "string" ? [] : [issue(path, "expected string")];
		case "number":
			return typeof value === "number" && Number.isFinite(value)
				? []
				: [issue(path, "expected number")];
		case "boolean":
			return typeof value === "boolean"
				? []
				: [issue(path, "expected boolean")];
		case "literal":
			return value === schema.value
				? []
				: [issue(path, `expected ${JSON.stringify(schema.value)}`)];
		case "array":
			if (!Array.isArray(value)) return [issue(path, "expected array")];
			return value.flatMap((item, index) =>
				validateWire(schema.items, item, `${path}[${index}]`),
			);
		case "record":
			if (!isPlainObject(value)) return [issue(path, "expected object")];
			return Object.entries(value).flatMap(([key, item]) =>
				validateWire(schema.values, item, `${path}.${key}`),
			);
		case "object": {
			if (!isPlainObject(value)) return [issue(path, "expected object")];
			const issues: WireIssue[] = [];
			for (const [name, property] of Object.entries(schema.properties)) {
				const item = value[name];
				if (item === undefined) {
					if (!property.optional)
						issues.push(issue(`${path}.${name}`, "required"));
					continue;
				}
				issues.push(...validateWire(property.schema, item, `${path}.${name}`));
			}
			for (const key of Object.keys(value)) {
				if (!(key in schema.properties)) {
					issues.push(issue(`${path}.${key}`, "unknown field"));
				}
			}
			return issues;
		}
		case "union": {
			const matches = schema.variants.some(
				(variant) => validateWire(variant, value, path).length === 0,
			);
			return matches ? [] : [issue(path, "no union variant matched")];
		}
	}
}

/**
 * Coerce string-only inputs (query strings, path params) toward the schema.
 * Only scalars are coerced; anything else is passed through for validation.
 */
export function coerceWire(schema: WireSchema, value: unknown): unknown {
	if (typeof value !== "string") {
		if (schema.kind === "object" && isPlainObject(value)) {
			const out: Record<string, unknown> = {};
			for (const [key, item] of Object.entries(value)) {
				const property = schema.properties[key];
				out[key] = property ? coerceWire(property.schema, item) : item;
			}
			return out;
		}
		return value;
	}
	switch (schema.kind) {
		case "number": {
			const parsed = Number(value);
			return value.trim() === "" || Number.isNaN(parsed) ? value : parsed;
		}
		case "boolean":
			return value === "true" ? true : value === "false" ? false : value;
		case "null":
			return value === "null" ? null : value;
		case "literal":
			return typeof schema.value === "string"
				? value
				: coerceWire(
						{ kind: typeof schema.value as "number" | "boolean" },
						value,
					);
		case "union": {
			for (const variant of schema.variants) {
				const coerced = coerceWire(variant, value);
				if (validateWire(variant, coerced).length === 0) return coerced;
			}
			return value;
		}
		default:
			return value;
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strip undeclared object fields recursively so an explicit `output: type<T>()`
 * contract cannot leak extra structural columns across the wire.
 */
export function projectWire(schema: WireSchema, value: unknown): unknown {
	if (value === undefined || value === null) return value;
	switch (schema.kind) {
		case "json":
		case "null":
		case "string":
		case "number":
		case "boolean":
		case "literal":
			return value;
		case "array":
			return Array.isArray(value)
				? value.map((item) => projectWire(schema.items, item))
				: value;
		case "record":
			if (!isPlainObject(value)) return value;
			return Object.fromEntries(
				Object.entries(value).map(([key, item]) => [
					key,
					projectWire(schema.values, item),
				]),
			);
		case "object": {
			if (!isPlainObject(value)) return value;
			const out: Record<string, unknown> = {};
			for (const [name, property] of Object.entries(schema.properties)) {
				if (name in value && value[name] !== undefined) {
					out[name] = projectWire(property.schema, value[name]);
				}
			}
			return out;
		}
		case "union": {
			for (const variant of schema.variants) {
				const projected = projectWire(variant, value);
				if (validateWire(variant, projected).length === 0) return projected;
			}
			return value;
		}
	}
}

function issue(path: string, message: string): WireIssue {
	return { path, message };
}
