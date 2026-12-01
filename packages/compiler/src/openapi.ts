import type { WireSchema } from "telos/internal/wire";
import type { ApplicationManifest } from "./model.ts";

type JsonSchema = Record<string, unknown>;

export function jsonSchemaOf(schema: WireSchema): JsonSchema {
	switch (schema.kind) {
		case "json":
			return {};
		case "null":
			return { type: "null" };
		case "string":
		case "number":
		case "boolean":
			return { type: schema.kind };
		case "literal":
			return { const: schema.value };
		case "array":
			return { type: "array", items: jsonSchemaOf(schema.items) };
		case "record":
			return {
				type: "object",
				additionalProperties: jsonSchemaOf(schema.values),
			};
		case "object": {
			const required = Object.entries(schema.properties)
				.filter(([, property]) => !property.optional)
				.map(([name]) => name);
			return {
				type: "object",
				properties: Object.fromEntries(
					Object.entries(schema.properties).map(([name, property]) => [
						name,
						jsonSchemaOf(property.schema),
					]),
				),
				...(required.length > 0 ? { required } : {}),
				additionalProperties: false,
			};
		}
		case "union":
			return { oneOf: schema.variants.map(jsonSchemaOf) };
	}
}

function errorEnvelopeSchema(codes: readonly string[]): JsonSchema {
	return {
		type: "object",
		properties: {
			error: {
				type: "object",
				properties: {
					code: { enum: codes },
					message: { type: "string" },
					details: {},
				},
				required: ["code", "message"],
			},
		},
		required: ["error"],
	};
}

export function openApiDocument(manifest: ApplicationManifest): JsonSchema {
	const paths: Record<string, Record<string, unknown>> = {};
	for (const api of manifest.apis) {
		if (!api.expose || !api.method || !api.path || api.mode === "raw") continue;
		const pathNames = [...api.path.matchAll(/:([^/]+)/gu)].map(
			(match) => match[1] ?? "",
		);
		const openApiPath = api.path.replace(/:([^/]+)/gu, "{$1}");
		const properties =
			api.request?.kind === "object" ? api.request.properties : {};
		const parameters: unknown[] = [];
		const bodyProperties: Record<
			string,
			{ schema: WireSchema; optional: boolean }
		> = {};
		for (const [name, property] of Object.entries(properties)) {
			if (pathNames.includes(name)) {
				parameters.push({
					name,
					in: "path",
					required: true,
					schema: jsonSchemaOf(property.schema),
				});
			} else if (api.method === "GET") {
				parameters.push({
					name,
					in: "query",
					required: !property.optional,
					schema: jsonSchemaOf(property.schema),
				});
			} else {
				bodyProperties[name] = property;
			}
		}
		const responses: Record<string, unknown> = api.response
			? {
					"200": {
						description: "OK",
						content: {
							"application/json": { schema: jsonSchemaOf(api.response) },
						},
					},
				}
			: { "204": { description: "No Content" } };
		const kindsByStatus = new Map<number, string[]>();
		for (const [kind, spec] of Object.entries(api.errors ?? {})) {
			kindsByStatus.set(spec.status, [
				...(kindsByStatus.get(spec.status) ?? []),
				kind,
			]);
		}
		if (api.rateLimit)
			kindsByStatus.set(429, [
				...(kindsByStatus.get(429) ?? []),
				"rate_limited",
			]);
		for (const [status, kinds] of [...kindsByStatus].sort(
			([left], [right]) => left - right,
		)) {
			responses[String(status)] = {
				description: kinds.join(", "),
				...(api.rateLimit && status === 429
					? {
							headers: {
								"Retry-After": {
									description: "Seconds until the rate limit resets",
									schema: { type: "integer" },
								},
							},
						}
					: {}),
				content: { "application/json": { schema: errorEnvelopeSchema(kinds) } },
			};
		}
		const operation: Record<string, unknown> = {
			operationId: api.address,
			tags: [api.module],
			...(parameters.length > 0 ? { parameters } : {}),
			responses,
		};
		if (api.method !== "GET" && Object.keys(bodyProperties).length > 0) {
			operation.requestBody = {
				required: true,
				content: {
					"application/json": {
						schema: jsonSchemaOf({
							kind: "object",
							properties: bodyProperties,
						}),
					},
				},
			};
		}
		paths[openApiPath] = {
			...paths[openApiPath],
			[api.method.toLowerCase()]: operation,
		};
	}
	return {
		openapi: "3.1.0",
		info: { title: manifest.app.name, version: "0.0.0" },
		paths,
	};
}
