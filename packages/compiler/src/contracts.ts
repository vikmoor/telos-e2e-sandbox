import { createHash } from "node:crypto";
import type { ApiContract, ApiMode, HttpMethod } from "telos/api";
import { canonicalJson, type WireSchema } from "telos/internal/wire";
import { validateBackground } from "telos/jobs";
import ts from "typescript";
import {
	type LiteralObject,
	literalValue,
	locationOf,
	staticExpression,
	staticLiteralObject,
	staticObjectEntries,
} from "./ast.ts";
import { factoryOf, isApiHelper, symbolAt } from "./symbols.ts";

const HTTP_METHODS = new Set<string>(["GET", "POST", "PUT", "PATCH", "DELETE"]);

function typeName(checker: ts.TypeChecker, type: ts.Type): string {
	return checker.typeToString(
		type,
		undefined,
		ts.TypeFormatFlags.NoTruncation |
			ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope,
	);
}

function withoutUndefined(type: ts.Type): ts.Type | undefined {
	if (!type.isUnion()) {
		return type.flags & ts.TypeFlags.Undefined ? undefined : type;
	}
	const retained = type.types.filter(
		(item) => !(item.flags & ts.TypeFlags.Undefined),
	);
	if (retained.length === 0) return undefined;
	if (retained.length === 1) return retained[0];
	return type;
}

function literalSchema(type: ts.Type): WireSchema | undefined {
	if (type.isStringLiteral()) return { kind: "literal", value: type.value };
	if (type.isNumberLiteral()) return { kind: "literal", value: type.value };
	if (type.flags & ts.TypeFlags.BooleanLiteral) {
		return {
			kind: "literal",
			value: (type as { intrinsicName?: string }).intrinsicName === "true",
		};
	}
	return undefined;
}

/**
 * Convert a TypeScript type into a wire schema. Throws with a readable
 * message for anything that cannot travel as JSON.
 */
export function schemaFor(
	checker: ts.TypeChecker,
	input: ts.Type,
	context: string,
	active: Set<ts.Type> = new Set(),
): WireSchema {
	const type = withoutUndefined(input);
	if (!type) throw new Error(`${context} resolves only to undefined.`);

	const literal = literalSchema(type);
	if (literal) return literal;
	if (type.aliasSymbol?.name === "JsonValue") return { kind: "json" };
	// Catalog endpoints carry compiler-generated wire schemas as JSON documents.
	// Their recursive types describe the documents rather than the API envelope.
	if (
		type.aliasSymbol?.name === "WireSchema" &&
		type.aliasSymbol.declarations?.some((declaration) =>
			declaration
				.getSourceFile()
				.fileName.replaceAll("\\", "/")
				.endsWith("/telos/src/internal/wire/index.ts"),
		)
	)
		return { kind: "json" };
	if (type.flags & ts.TypeFlags.String) return { kind: "string" };
	if (type.flags & ts.TypeFlags.Number) return { kind: "number" };
	if (type.flags & ts.TypeFlags.Boolean) return { kind: "boolean" };
	if (type.flags & ts.TypeFlags.Null) return { kind: "null" };
	if (type.flags & ts.TypeFlags.Unknown) return { kind: "json" };
	if (
		type.flags &
		(ts.TypeFlags.Any |
			ts.TypeFlags.Never |
			ts.TypeFlags.TypeParameter |
			ts.TypeFlags.ESSymbol |
			ts.TypeFlags.BigInt |
			ts.TypeFlags.Void)
	) {
		throw new Error(
			`${context} uses unsupported wire type ${typeName(checker, type)}. Annotate the handler explicitly.`,
		);
	}
	if (type.isUnion()) {
		const variants = type.types
			.filter((item) => !(item.flags & ts.TypeFlags.Undefined))
			.map((item) => schemaFor(checker, item, context, active));
		// `boolean` arrives as the union true | false.
		if (
			variants.length === 2 &&
			variants.every(
				(variant) =>
					variant.kind === "literal" && typeof variant.value === "boolean",
			)
		) {
			return { kind: "boolean" };
		}
		variants.sort((left, right) =>
			canonicalJson(left).localeCompare(canonicalJson(right)),
		);
		return { kind: "union", variants };
	}
	if (typeName(checker, type) === "Date") {
		throw new Error(
			`${context} uses Date. Send ISO strings on the wire instead.`,
		);
	}
	if (checker.isTupleType(type)) {
		throw new Error(`${context} uses a tuple, which is not supported yet.`);
	}
	if (checker.isArrayType(type)) {
		const [item] = checker.getTypeArguments(type as ts.TypeReference);
		if (!item) throw new Error(`${context} has an unresolved array item type.`);
		return { kind: "array", items: schemaFor(checker, item, context, active) };
	}
	// Unwrap branded primitives such as `type OrderId = string & { readonly __brand: "OrderId" }`.
	if (type.isIntersection()) {
		const primitive = type.types.find(
			(part) =>
				Boolean(literalSchema(part)) ||
				Boolean(
					part.flags &
						(ts.TypeFlags.String |
							ts.TypeFlags.Number |
							ts.TypeFlags.Boolean |
							ts.TypeFlags.BooleanLiteral),
				),
		);
		if (
			primitive &&
			type.types.every(
				(part) =>
					part === primitive || Boolean(part.flags & ts.TypeFlags.Object),
			)
		) {
			return schemaFor(checker, primitive, context, active);
		}
	}
	if (!(type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection))) {
		throw new Error(
			`${context} uses unsupported wire type ${typeName(checker, type)}.`,
		);
	}
	if (active.has(type)) {
		throw new Error(`${context} contains a cyclic object type.`);
	}
	active.add(type);
	try {
		const symbol = type.getSymbol();
		if (
			symbol?.declarations?.some(
				(declaration) =>
					ts.isClassDeclaration(declaration) ||
					ts.isClassExpression(declaration),
			)
		) {
			throw new Error(
				`${context} uses class instance ${typeName(checker, type)}.`,
			);
		}
		if (type.getCallSignatures().length > 0) {
			throw new Error(`${context} contains a function value.`);
		}
		const properties = type.getProperties();
		const stringIndex = checker.getIndexTypeOfType(type, ts.IndexKind.String);
		if (stringIndex) {
			if (properties.length > 0) {
				throw new Error(
					`${context} mixes named fields with a string index signature.`,
				);
			}
			return {
				kind: "record",
				values: schemaFor(checker, stringIndex, context, active),
			};
		}
		const entries: [string, { schema: WireSchema; optional: boolean }][] = [];
		for (const property of properties) {
			const declaration =
				property.valueDeclaration ?? property.declarations?.[0];
			const propertyType = declaration
				? checker.getTypeOfSymbolAtLocation(property, declaration)
				: checker.getTypeOfSymbol(property);
			const cleaned = withoutUndefined(propertyType);
			if (!cleaned) continue;
			entries.push([
				property.name,
				{
					schema: schemaFor(
						checker,
						cleaned,
						`${context}.${property.name}`,
						active,
					),
					optional: Boolean(property.flags & ts.SymbolFlags.Optional),
				},
			]);
		}
		entries.sort(([left], [right]) => left.localeCompare(right));
		return { kind: "object", properties: Object.fromEntries(entries) };
	} finally {
		active.delete(type);
	}
}

function propertyTypeOf(
	checker: ts.TypeChecker,
	type: ts.Type,
	name: string,
): ts.Type | undefined {
	const property = type.getProperty(name);
	return property ? checker.getTypeOfSymbol(property) : undefined;
}

function booleanLiteralOf(
	checker: ts.TypeChecker,
	type: ts.Type,
	name: string,
): boolean | undefined {
	const property = propertyTypeOf(checker, type, name);
	if (!property || !(property.flags & ts.TypeFlags.BooleanLiteral))
		return undefined;
	return (property as { intrinsicName?: string }).intrinsicName === "true";
}

function stringLiteralsOf(
	checker: ts.TypeChecker,
	type: ts.Type,
	name: string,
): string[] | undefined {
	const property = propertyTypeOf(checker, type, name);
	if (!property) return undefined;
	const members = property.isUnion() ? property.types : [property];
	const literals = members.filter((member): member is ts.StringLiteralType =>
		member.isStringLiteral(),
	);
	return literals.length === members.length
		? literals.map((literal) => literal.value)
		: undefined;
}

type OutcomeShape = {
	/** Types carried by `ok(value)` branches, `never` removed. Empty means a void response. */
	readonly values: readonly ts.Type[];
	readonly kinds: readonly string[];
};

/**
 * Recognize the `Outcome<T, E>` shape on a handler's awaited return type:
 * a union whose members all carry a literal `ok` flag. Returns undefined for
 * plain return types.
 */
function outcomeShapeOf(
	checker: ts.TypeChecker,
	type: ts.Type,
	context: string,
): OutcomeShape | undefined {
	const members = type.isUnion() ? type.types : [type];
	const flags = members.map((member) =>
		booleanLiteralOf(checker, member, "ok"),
	);
	if (flags.every((flag) => flag === undefined)) return undefined;
	if (flags.some((flag) => flag === undefined)) {
		throw new Error(
			`${context} mixes Outcome variants with a plain value. Return ok(...) everywhere.`,
		);
	}
	const values: ts.Type[] = [];
	const kinds = new Set<string>();
	members.forEach((member, index) => {
		if (flags[index]) {
			const value = propertyTypeOf(checker, member, "value");
			if (!value)
				throw new Error(
					`${context} ok variant has no value. Use ok(...) from telos/api.`,
				);
			if (!(value.flags & ts.TypeFlags.Never)) values.push(value);
			return;
		}
		const literals = stringLiteralsOf(checker, member, "kind");
		if (!literals) {
			throw new Error(
				`${context} fail variant needs a string literal kind. Use fail("kind") from telos/api.`,
			);
		}
		for (const literal of literals) kinds.add(literal);
	});
	return { values, kinds: [...kinds].sort() };
}

type ErrorTable = Readonly<
	Record<string, { readonly status: number; readonly message?: string }>
>;

function errorTableOf(
	raw: LiteralObject[string] | undefined,
	context: string,
	expose: boolean,
	design: boolean,
): { readonly table: ErrorTable; readonly pendingStatuses: boolean } {
	if (raw === undefined) return { table: {}, pendingStatuses: false };
	if (Array.isArray(raw)) {
		if (expose && !design) {
			throw new Error(
				`${context} is exposed and must map each error kind to an HTTP status.`,
			);
		}
		const table: Record<string, { status: number; message?: string }> = {};
		for (const item of raw) {
			if (typeof item !== "string" || !/^[a-zA-Z][a-zA-Z0-9]*$/u.test(item)) {
				throw new Error(
					`${context} error kind "${String(item)}" must be an identifier such as "noteNotFound".`,
				);
			}
			if (item in table) {
				throw new Error(`${context} declares duplicate error kind "${item}".`);
			}
			table[item] = { status: 422 };
		}
		return { table, pendingStatuses: expose && design };
	}
	if (typeof raw !== "object")
		throw new Error(
			`${context} errors must be an object literal or string array.`,
		);
	const table: Record<string, { status: number; message?: string }> = {};
	for (const [kind, spec] of Object.entries(raw)) {
		if (typeof spec === "number") {
			table[kind] = { status: spec };
			continue;
		}
		if (typeof spec !== "object" || Array.isArray(spec)) {
			throw new Error(
				`${context} errors.${kind} must be a status number or { status, message? }.`,
			);
		}
		const entry = spec as LiteralObject;
		if (typeof entry.status !== "number") {
			throw new Error(
				`${context} errors.${kind} must be a status number or { status, message? }.`,
			);
		}
		table[kind] = {
			status: entry.status,
			...(typeof entry.message === "string" ? { message: entry.message } : {}),
		};
	}
	return { table, pendingStatuses: false };
}

function responseSchemaOf(
	checker: ts.TypeChecker,
	values: readonly ts.Type[],
	context: string,
): WireSchema | undefined {
	const present = values.filter((value) => {
		const cleaned = withoutUndefined(value);
		return cleaned !== undefined && !(cleaned.flags & ts.TypeFlags.Void);
	});
	if (present.length === 0) return undefined;
	if (present.length === 1 && present[0])
		return schemaFor(checker, present[0], context);
	const variants = present
		.map((value) => schemaFor(checker, value, context))
		.sort((left, right) =>
			canonicalJson(left).localeCompare(canonicalJson(right)),
		);
	return { kind: "union", variants };
}

function isTypeContractType(
	schemaType: ts.Type,
	expression: ts.Expression,
	program?: ts.Program,
): boolean {
	if (program && isApiHelper(program, expression, "type")) return true;
	if (schemaType.symbol?.name === "TypeContract") return true;
	return schemaType.getProperties().some((property) => {
		const declaration = property.valueDeclaration ?? property.declarations?.[0];
		return Boolean(
			declaration &&
				ts.isPropertySignature(declaration) &&
				declaration.name.getText() === "[TYPE_CONTRACT]",
		);
	});
}

function isUnimplementedExpression(
	checker: ts.TypeChecker,
	expression: ts.Expression,
	program?: ts.Program,
): boolean {
	if (program && isApiHelper(program, expression, "unimplemented")) return true;
	const type = checker.getTypeAtLocation(expression);
	if (type.symbol?.name === "Unimplemented") return true;
	return type.getProperties().some((property) => {
		const declaration = property.valueDeclaration ?? property.declarations?.[0];
		return Boolean(
			declaration &&
				ts.isPropertySignature(declaration) &&
				declaration.name.getText() === "[UNIMPLEMENTED]",
		);
	});
}

type InputSpec = {
	readonly inputType: ts.Type;
	readonly outputType: ts.Type;
	readonly refined: boolean;
};

/** Extract `input` Standard Schema or `type<T>()` from operation options. */
function inputSpecOf(
	checker: ts.TypeChecker,
	optionsNode: ts.Expression,
	program?: ts.Program,
): InputSpec | undefined {
	const property = staticObjectEntries(
		checker,
		optionsNode,
		"operation options",
	).get("input");
	if (!property) return undefined;
	const schemaType = checker.getTypeAtLocation(property);
	const standard = propertyTypeOf(checker, schemaType, "~standard");
	const types = standard
		? propertyTypeOf(checker, standard, "types")
		: undefined;
	const present = types ? withoutUndefined(types) : undefined;
	const inputType = present
		? propertyTypeOf(checker, present, "input")
		: undefined;
	const outputType = present
		? propertyTypeOf(checker, present, "output")
		: undefined;
	if (!inputType || !outputType) {
		throw new Error(
			"Operation input must be a Standard Schema or type<T>() whose types are known to TypeScript.",
		);
	}
	const isTypeOnly = isTypeContractType(schemaType, property, program);
	return { inputType, outputType, refined: !isTypeOnly };
}

/** Extract explicit `output: type<T>()` from operation options. */
function outputTypeOf(
	checker: ts.TypeChecker,
	optionsNode: ts.Expression,
	program?: ts.Program,
): ts.Type | undefined {
	const property = staticObjectEntries(
		checker,
		optionsNode,
		"operation options",
	).get("output");
	if (!property) return undefined;
	const schemaType = checker.getTypeAtLocation(property);
	if (!isTypeContractType(schemaType, property, program)) {
		throw new Error("Operation output must be a type<T>() contract.");
	}
	const standard = propertyTypeOf(checker, schemaType, "~standard");
	const types = standard
		? propertyTypeOf(checker, standard, "types")
		: undefined;
	const present = types ? withoutUndefined(types) : undefined;
	const outputType = present
		? propertyTypeOf(checker, present, "output")
		: undefined;
	if (!outputType) {
		throw new Error(
			"Operation output must be a type<T>() whose type is known to TypeScript.",
		);
	}
	return outputType;
}

export type EndpointSource = {
	readonly module: string;
	readonly name: string;
	readonly initializer: ts.Expression;
	readonly call?: ts.CallExpression;
};

export type CompileEndpointOptions = {
	readonly design?: boolean;
	readonly program?: ts.Program;
};

export type CompiledEndpoint = ApiContract & {
	readonly unimplemented?: true;
	readonly explicitOutput?: true;
	readonly httpPending?: true;
	readonly contractUnknown?: true;
};

/** Thrown in design mode when a legacy endpoint (without explicit `output`) cannot resolve its contract from a broken handler. */
export class ContractUnknownError extends Error {
	constructor(
		readonly address: string,
		readonly mode: ApiMode,
		readonly expose: boolean,
		message: string,
	) {
		super(message);
		this.name = "ContractUnknownError";
	}
}

function isVoidType(type: ts.Type): boolean {
	const cleaned = withoutUndefined(type);
	return cleaned === undefined || Boolean(cleaned.flags & ts.TypeFlags.Void);
}

function idempotencyOf(
	raw: LiteralObject[string] | undefined,
	mode: ApiMode,
	address: string,
	context: string,
	request: WireSchema | undefined,
	errors: ErrorTable,
): { readonly key: string; readonly operation: string } | undefined {
	if (raw === undefined) return undefined;
	if (mode !== "command") {
		throw new Error(
			`${context} idempotency is only supported on command endpoints.`,
		);
	}
	if (typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error(
			`${context} idempotency must be an object { key, operation? }.`,
		);
	}
	const spec = raw as LiteralObject;
	if (typeof spec.key !== "string" || !spec.key.trim()) {
		throw new Error(`${context} idempotency.key must be a non-empty string.`);
	}
	if (
		spec.operation !== undefined &&
		(typeof spec.operation !== "string" || !spec.operation.trim())
	) {
		throw new Error(
			`${context} idempotency.operation must be a non-empty string when provided.`,
		);
	}
	const field =
		request?.kind === "object" ? request.properties[spec.key] : undefined;
	if (!field) {
		throw new Error(
			`${context} idempotency.key "${spec.key}" is not a request field.`,
		);
	}
	if (field.optional) {
		throw new Error(
			`${context} idempotency.key "${spec.key}" cannot be optional.`,
		);
	}
	if (field.schema.kind !== "string") {
		throw new Error(
			`${context} idempotency.key "${spec.key}" must be a string field.`,
		);
	}
	if (!("idempotencyConflict" in errors)) {
		throw new Error(
			`${context} declares idempotency and must include "idempotencyConflict" in its errors.`,
		);
	}
	return {
		key: spec.key,
		operation: typeof spec.operation === "string" ? spec.operation : address,
	};
}

function operationPolicies(
	checker: ts.TypeChecker,
	program: ts.Program | undefined,
	options: ts.Expression | undefined,
	mode: ApiMode,
	context: string,
): Pick<ApiContract, "cache" | "rateLimit"> {
	if (!options) return {};
	const entries = staticObjectEntries(checker, options, context);
	const policies: {
		cache?: NonNullable<ApiContract["cache"]>;
		rateLimit?: NonNullable<ApiContract["rateLimit"]>;
	} = {};
	for (const kind of ["cache", "rateLimit"] as const) {
		const policy = entries.get(kind);
		if (!policy) continue;
		if (mode === "raw" || (kind === "cache" && mode !== "query"))
			throw new Error(
				`${context} cannot apply ${kind} to a ${mode} operation.`,
			);
		const fields = staticObjectEntries(checker, policy, `${context} ${kind}`);
		const handleKey = kind === "cache" ? "store" : "limiter";
		for (const field of fields.keys())
			if (
				field !== handleKey &&
				field !== "scope" &&
				!(kind === "cache" && field === "ttlSeconds")
			)
				throw new Error(
					`${context} has unknown ${kind} policy option "${field}".`,
				);
		const handle = fields.get(handleKey);
		const declaration =
			handle && staticExpression(checker, handle, context, new Set());
		if (
			!declaration ||
			!ts.isCallExpression(declaration) ||
			(program
				? factoryOf(program, declaration)
				: symbolAt(checker, declaration.expression)?.name) !== kind ||
			!declaration.arguments[0]
		)
			throw new Error(
				`${context} ${kind} requires a declared ${kind} resource.`,
			);
		const name = literalValue(
			staticExpression(checker, declaration.arguments[0], context, new Set()),
			context,
		);
		if (typeof name !== "string")
			throw new Error(`${context} requires a named ${kind} resource.`);
		const scope = fields.get("scope");
		const scopeType = scope && checker.getTypeAtLocation(scope);
		const scoped = !!scopeType?.getCallSignatures().length;
		if (kind === "cache") {
			if (
				!scoped &&
				!(scopeType?.isStringLiteral() && scopeType.value === "public")
			)
				throw new Error(
					`${context} cache scope must be "public" or an authorization callback.`,
				);
			const ttl = fields.get("ttlSeconds");
			const seconds =
				ttl &&
				literalValue(
					staticExpression(checker, ttl, context, new Set()),
					context,
				);
			if (
				typeof seconds !== "number" ||
				!Number.isSafeInteger(seconds) ||
				seconds < 1 ||
				seconds > Math.floor(Number.MAX_SAFE_INTEGER / 1000)
			)
				throw new Error(
					`${context} cache ttlSeconds must be a positive integer.`,
				);
			policies.cache = {
				store: name,
				ttlSeconds: seconds,
				scope: scoped ? "scoped" : "public",
			};
		} else {
			if (scope && !scoped)
				throw new Error(
					`${context} rateLimit scope must be an authorization callback.`,
				);
			policies.rateLimit = { limiter: name, scope: scoped ? "scoped" : "app" };
		}
	}
	return policies;
}

/** Compile a query, command, or raw HTTP declaration into its wire contract. */
export function compileEndpoint(
	checker: ts.TypeChecker,
	endpoint: EndpointSource,
	compileOptions: CompileEndpointOptions = {},
): CompiledEndpoint {
	const design = compileOptions.design === true;
	const program = compileOptions.program;
	const address = `${endpoint.module}.${endpoint.name}`;
	const context = `API ${address}`;
	const call =
		endpoint.call ??
		(ts.isCallExpression(endpoint.initializer)
			? endpoint.initializer
			: undefined);
	if (!call) {
		throw new Error(
			`${context} must be initialized with a direct query(), command(), or rawHttp() call (${locationOf(endpoint.initializer)}).`,
		);
	}
	const handler = call.arguments.at(-1);
	const optionsNode =
		call.arguments.length === 2 ? call.arguments[0] : undefined;
	if (!handler || call.arguments.length > 2) {
		throw new Error(`${context} needs a handler and accepts optional options.`);
	}
	const options = optionsNode
		? staticLiteralObject(checker, optionsNode, `${context} options`, [
				"input",
				"output",
				"cache",
				"rateLimit",
			])
		: {};
	for (const key of Object.keys(options)) {
		if (!["http", "background", "idempotency", "errors"].includes(key))
			throw new Error(`${context} has unknown operation option "${key}".`);
	}
	const factory = symbolAt(checker, call.expression)?.name;
	const mode = factory === "rawHttp" ? "raw" : factory;
	if (mode !== "query" && mode !== "command" && mode !== "raw") {
		throw new Error(`${context} must use query(), command(), or rawHttp().`);
	}
	const policies = operationPolicies(
		checker,
		program,
		optionsNode,
		mode,
		context,
	);
	const background = validateBackground(options.background, mode);
	const http = options.http;
	if (
		http !== undefined &&
		(!http || typeof http !== "object" || Array.isArray(http))
	)
		throw new Error(`${context} http must be a route object.`);
	const expose = http !== undefined;
	if (background?.mode === "required" && expose)
		throw new Error(
			`${context}: background.mode required cannot expose a direct HTTP route. Use a separate endpoint that enqueues it.`,
		);
	const method = http && "method" in http ? http.method : undefined;
	const path = http && "path" in http ? http.path : undefined;
	if (
		method !== undefined &&
		(typeof method !== "string" || !HTTP_METHODS.has(method))
	) {
		throw new Error(
			`${context} method must be one of ${[...HTTP_METHODS].join(", ")}.`,
		);
	}
	if (
		path !== undefined &&
		(typeof path !== "string" || !path.startsWith("/"))
	) {
		throw new Error(`${context} path must start with "/".`);
	}
	const missingHttpBinding = expose && (!method || !path);
	if (missingHttpBinding && !design) {
		throw new Error(`${context} is exposed and needs both method and path.`);
	}
	const isStub = isUnimplementedExpression(checker, handler, program);
	if (isStub && !design) {
		throw new Error(
			`${context} is unimplemented. Replace unimplemented() with a handler before building.`,
		);
	}
	const inputSpec = optionsNode
		? inputSpecOf(checker, optionsNode, program)
		: undefined;
	const explicitOutputType = optionsNode
		? outputTypeOf(checker, optionsNode, program)
		: undefined;
	if (mode === "raw") {
		// A raw handler owns its Request and Response; there is no wire contract to extract.
		if (!expose) throw new Error(`${context} is raw and must be exposed.`);
		if (
			options.errors !== undefined ||
			options.idempotency !== undefined ||
			inputSpec ||
			explicitOutputType
		) {
			throw new Error(
				`${context} is raw and takes no errors table, input schema, output contract, or idempotency.`,
			);
		}
		const contract = {
			address,
			module: endpoint.module,
			name: endpoint.name,
			mode: "raw" as const,
			expose: true,
			...(method ? { method: method as HttpMethod } : {}),
			...(path ? { path: path as string } : {}),
		};
		return {
			...contract,
			fingerprint: createHash("sha256")
				.update(canonicalJson(contract))
				.digest("hex"),
			...(isStub ? { unimplemented: true as const } : {}),
			...(missingHttpBinding ? { httpPending: true as const } : {}),
		};
	}

	const { table: errors, pendingStatuses } = errorTableOf(
		options.errors,
		context,
		expose,
		design,
	);
	const httpPending = missingHttpBinding || pendingStatuses;

	if (design && (isStub || explicitOutputType)) {
		if (isStub && !explicitOutputType) {
			throw new Error(
				`${context} uses unimplemented() and requires an explicit output: type<T>() contract.`,
			);
		}
		let requestType = inputSpec
			? isVoidType(inputSpec.inputType)
				? undefined
				: inputSpec.inputType
			: undefined;
		if (!inputSpec && !isStub) {
			const signature = checker.getSignaturesOfType(
				checker.getTypeAtLocation(handler),
				ts.SignatureKind.Call,
			)[0];
			const parameter = signature?.getParameters()[0];
			if (parameter) {
				const inferred = checker.getTypeOfSymbolAtLocation(
					parameter,
					parameter.valueDeclaration ?? handler,
				);
				if (!isVoidType(inferred)) requestType = inferred;
			}
		}
		const request = requestType
			? schemaFor(checker, requestType, `${context} request`)
			: undefined;
		if (request && request.kind !== "object") {
			throw new Error(`${context} request must be an object type.`);
		}
		if (path) {
			for (const match of path.matchAll(/:([^/]+)/gu)) {
				const name = match[1] ?? "";
				const property = request?.properties[name];
				if (!property) {
					throw new Error(
						`${context} path param "${name}" is not a request field.`,
					);
				}
				if (property.optional) {
					throw new Error(
						`${context} path param "${name}" cannot be optional.`,
					);
				}
			}
		}
		const idempotency = idempotencyOf(
			options.idempotency,
			mode as ApiMode,
			address,
			context,
			request,
			errors,
		);
		const response =
			explicitOutputType && !isVoidType(explicitOutputType)
				? schemaFor(checker, explicitOutputType, `${context} response`)
				: undefined;
		const contract = {
			address,
			module: endpoint.module,
			name: endpoint.name,
			mode: mode as ApiMode,
			...policies,
			...(background ? { background } : {}),
			...(idempotency ? { idempotency } : {}),
			expose,
			...(method ? { method: method as HttpMethod } : {}),
			...(path ? { path } : {}),
			...(request ? { request } : {}),
			...(response ? { response } : {}),
			...(Object.keys(errors).length > 0 ? { errors } : {}),
			...(inputSpec?.refined ? { refined: true as const } : {}),
		};
		const jobFingerprint = background
			? createHash("sha256")
					.update(
						canonicalJson({
							address,
							...(request ? { request } : {}),
							...(inputSpec?.refined ? { refined: true as const } : {}),
						}),
					)
					.digest("hex")
			: undefined;
		return {
			...contract,
			fingerprint: createHash("sha256")
				.update(canonicalJson(contract))
				.digest("hex"),
			...(jobFingerprint ? { jobFingerprint } : {}),
			...(isStub ? { unimplemented: true as const } : {}),
			...(explicitOutputType ? { explicitOutput: true as const } : {}),
			...(httpPending ? { httpPending: true as const } : {}),
		};
	}

	const signature = checker.getSignaturesOfType(
		checker.getTypeAtLocation(handler),
		ts.SignatureKind.Call,
	)[0];
	if (!signature) {
		if (design && !explicitOutputType) {
			throw new ContractUnknownError(
				address,
				mode as ApiMode,
				expose,
				`${context} has no explicit output: type<T>() and its handler cannot be resolved.`,
			);
		}
		throw new Error(`${context} handler is not callable.`);
	}
	const parameter = signature.getParameters()[0];
	const handlerParamType = parameter
		? checker.getTypeOfSymbolAtLocation(
				parameter,
				parameter.valueDeclaration ?? handler,
			)
		: undefined;
	if (
		inputSpec &&
		handlerParamType &&
		!isVoidType(inputSpec.outputType) &&
		!checker.isTypeAssignableTo(inputSpec.outputType, handlerParamType)
	) {
		throw new Error(
			`${context} handler parameter type ${typeName(checker, handlerParamType)} does not accept declared input ${typeName(checker, inputSpec.outputType)}.`,
		);
	}
	const requestType = inputSpec
		? isVoidType(inputSpec.inputType)
			? undefined
			: inputSpec.inputType
		: handlerParamType && !isVoidType(handlerParamType)
			? handlerParamType
			: undefined;
	const returned = checker.getReturnTypeOfSignature(signature);
	const responseType = checker.getAwaitedType(returned) ?? returned;
	if (
		design &&
		!explicitOutputType &&
		Boolean(responseType.flags & ts.TypeFlags.Any)
	) {
		throw new ContractUnknownError(
			address,
			mode as ApiMode,
			expose,
			`${context} relies on handler return inference, which currently resolves to any/error. Add output: type<T>() to anchor its contract.`,
		);
	}

	const request = requestType
		? schemaFor(checker, requestType, `${context} request`)
		: undefined;
	if (request && request.kind !== "object") {
		throw new Error(`${context} request must be an object type.`);
	}
	if (path) {
		for (const match of path.matchAll(/:([^/]+)/gu)) {
			const name = match[1] ?? "";
			const property = request?.properties[name];
			if (!property) {
				throw new Error(
					`${context} path param "${name}" is not a request field.`,
				);
			}
			if (property.optional) {
				throw new Error(`${context} path param "${name}" cannot be optional.`);
			}
		}
	}
	const outcome = outcomeShapeOf(checker, responseType, `${context} response`);
	let response: WireSchema | undefined;
	if (outcome) {
		const declared = Object.keys(errors).sort();
		const missing = outcome.kinds.filter((kind) => !(kind in errors));
		if (missing.length > 0) {
			throw new Error(
				`${context} returns fail kind(s) ${missing.map((kind) => `"${kind}"`).join(", ")} that are not in its errors table.`,
			);
		}
		const unused = declared.filter((kind) => !outcome.kinds.includes(kind));
		if (unused.length > 0) {
			throw new Error(
				`${context} declares error kind(s) ${unused.map((kind) => `"${kind}"`).join(", ")} that the handler never returns.`,
			);
		}
		if (explicitOutputType) {
			if (isVoidType(explicitOutputType)) {
				const firstNonVoid = outcome.values.find((value) => !isVoidType(value));
				if (firstNonVoid) {
					throw new Error(
						`${context} declares void output, but handler returns ${typeName(checker, firstNonVoid)}.`,
					);
				}
				response = undefined;
			} else {
				for (const value of outcome.values) {
					if (!checker.isTypeAssignableTo(value, explicitOutputType)) {
						throw new Error(
							`${context} handler returns ${typeName(checker, value)}, which is not assignable to declared output ${typeName(checker, explicitOutputType)}.`,
						);
					}
				}
				response = schemaFor(
					checker,
					explicitOutputType,
					`${context} response`,
				);
			}
		} else {
			response = responseSchemaOf(
				checker,
				outcome.values,
				`${context} response`,
			);
		}
	} else {
		if (Object.keys(errors).length > 0) {
			throw new Error(
				`${context} declares errors but its handler does not return an Outcome.`,
			);
		}
		if (explicitOutputType) {
			if (isVoidType(explicitOutputType)) {
				if (!isVoidType(responseType)) {
					throw new Error(
						`${context} declares void output, but handler returns ${typeName(checker, responseType)}.`,
					);
				}
				response = undefined;
			} else {
				if (!checker.isTypeAssignableTo(responseType, explicitOutputType)) {
					throw new Error(
						`${context} handler returns ${typeName(checker, responseType)}, which is not assignable to declared output ${typeName(checker, explicitOutputType)}.`,
					);
				}
				response = schemaFor(
					checker,
					explicitOutputType,
					`${context} response`,
				);
			}
		} else {
			response = isVoidType(responseType)
				? undefined
				: schemaFor(checker, responseType, `${context} response`);
		}
	}

	const idempotency = idempotencyOf(
		options.idempotency,
		mode as ApiMode,
		address,
		context,
		request,
		errors,
	);
	const contract = {
		address,
		module: endpoint.module,
		name: endpoint.name,
		mode: mode as ApiMode,
		...policies,
		...(background ? { background } : {}),
		...(idempotency ? { idempotency } : {}),
		expose,
		...(method ? { method: method as HttpMethod } : {}),
		...(path ? { path } : {}),
		...(request ? { request } : {}),
		...(response ? { response } : {}),
		...(outcome && Object.keys(errors).length > 0 ? { errors } : {}),
		...(inputSpec?.refined ? { refined: true as const } : {}),
	};
	const jobFingerprint = background
		? createHash("sha256")
				.update(
					canonicalJson({
						address,
						...(request ? { request } : {}),
						...(inputSpec?.refined ? { refined: true as const } : {}),
					}),
				)
				.digest("hex")
		: undefined;
	return {
		...contract,
		fingerprint: createHash("sha256")
			.update(canonicalJson(contract))
			.digest("hex"),
		...(jobFingerprint ? { jobFingerprint } : {}),
		...(explicitOutputType ? { explicitOutput: true as const } : {}),
		...(httpPending ? { httpPending: true as const } : {}),
	};
}
