import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { ApiMode, HttpMethod } from "telos/api";
import type { BackgroundOptions } from "telos/jobs";
import ts from "typescript";
import { literalValue, staticObjectEntries } from "./ast.ts";
import type { ContractBoundaryWarning } from "./boundaries.ts";
import { loadCompilerOptions } from "./compile.ts";
import { walkValueDependencies } from "./dependencies.ts";
import {
	type CompatibilityWarning,
	type CompileDesignOptions,
	compileDesign,
	type DeclarationState,
	discoverBehaviorTests,
	findExportedCall,
	type ImplementationState,
	projectDesignSources,
} from "./design.ts";
import { discoverFiles } from "./discover.ts";
import type { ApplicationManifest } from "./model.ts";
import { createApplicationProgram } from "./program.ts";
import { factoryOf, isApiHelper, symbolAt } from "./symbols.ts";
import { tsTypeOf } from "./types.ts";

export type ModelError = {
	readonly kind: string;
	readonly status?: number;
	readonly message?: string;
};

export type ModelUnitOfWorkSpan = {
	readonly database: string;
	readonly repositories: readonly string[];
	readonly enqueues: readonly string[];
};

export type ModelObservedFlows = {
	readonly calls: readonly string[];
	readonly enqueues: readonly string[];
	readonly ports: readonly string[];
	readonly repositories?: readonly string[];
	readonly repositoryMethods?: readonly string[];
	readonly readers?: readonly string[];
	readonly domainSymbols?: readonly string[];
	readonly unitOfWork: readonly ModelUnitOfWorkSpan[];
};

export type ModelEndpoint = {
	readonly name: string;
	readonly address: string;
	readonly file: string;
	readonly line?: number;
	readonly mode: ApiMode;
	readonly description?: string;
	readonly inputType?: string;
	readonly inputSchemaSource?: string;
	readonly inputSchemaFile?: string;
	readonly inputSchemaLine?: number;
	readonly outputType?: string;
	readonly errors: readonly ModelError[];
	readonly expose: boolean;
	readonly http?: { readonly method: HttpMethod; readonly path: string };
	readonly httpPending?: true;
	readonly background?: BackgroundOptions;
	readonly idempotency?: { readonly key: string; readonly operation: string };
	readonly declaration: DeclarationState;
	readonly implementation: ImplementationState;
	readonly handlerHash?: string;
	readonly handlerFile?: string;
	readonly handlerLine?: number;
	readonly handlerSource?: string;
	readonly observedFlows?: ModelObservedFlows;
};

export type ModelPortMethod = {
	readonly name: string;
	readonly signature: string;
	readonly description?: string;
};

export type ModelPort = {
	readonly name: string;
	readonly module?: string;
	readonly file: string;
	readonly line?: number;
	readonly description?: string;
	readonly interfaceType: string;
	readonly methods: readonly ModelPortMethod[];
	readonly declaration: "defined" | "unimplemented";
	readonly implementation: ImplementationState;
};

export type ModelModule = {
	readonly name: string;
	readonly file: string;
	readonly description?: string;
	readonly dependsOn: readonly string[];
	readonly observedDependencies: readonly string[];
	readonly endpoints: readonly ModelEndpoint[];
	readonly ports: readonly ModelPort[];
};

export type ModelDomainSymbol = {
	readonly name: string;
	readonly kind: "type" | "interface" | "enum" | "function";
	readonly module?: string;
	readonly file: string;
	readonly line: number;
	readonly description?: string;
	readonly definition: string;
	readonly bodyHash?: string;
	readonly bodySource?: string;
};

export type ModelBehaviorCase = {
	readonly name: string;
	readonly line: number;
	readonly endpoints: readonly string[];
};

export type ModelBehaviorTest = {
	readonly file: string;
	readonly cases: readonly ModelBehaviorCase[];
};

export type ArchitectureLayer =
	| "domain"
	| "application"
	| "boundaries"
	| "infrastructure"
	| "verification";

export type ChangeRisk =
	| "breaking"
	| "behavior"
	| "boundary"
	| "migration"
	| "logic"
	| "additive"
	| "docs";

export type ModelInfraMethod = {
	readonly name: string;
	readonly line?: number;
	readonly source: string;
};

export type ModelInfraItem = {
	readonly kind: "repository" | "reader" | "database";
	readonly name: string;
	readonly module?: string;
	readonly file: string;
	readonly bodyHash?: string;
	readonly bodySource?: string;
	readonly methods?: readonly ModelInfraMethod[];
	readonly migrations?: readonly string[];
	readonly migrationSources?: readonly {
		readonly name: string;
		readonly sql: string;
	}[];
};

export type ApplicationModel = {
	readonly version: 1;
	readonly application: string;
	readonly modules: readonly ModelModule[];
	readonly domain: readonly ModelDomainSymbol[];
	readonly behaviorTests: readonly ModelBehaviorTest[];
	readonly compatibility: readonly CompatibilityWarning[];
	readonly contractBoundaries: readonly ContractBoundaryWarning[];
	readonly infrastructure?: readonly ModelInfraItem[];
};

export type ModelChange = {
	readonly layer: ArchitectureLayer;
	readonly risk: ChangeRisk;
	readonly category:
		| "module"
		| "endpoint"
		| "port"
		| "domain"
		| "behavior_test"
		| "infrastructure";
	readonly kind: "added" | "removed" | "changed";
	readonly target: string;
	readonly field?: string;
	readonly file?: string;
	readonly line?: number;
	readonly summary: string;
	readonly requiresImplementationReview: boolean;
	readonly before?: string;
	readonly after?: string;
	readonly format?: "code" | "text" | "list";
	readonly usedBy?: readonly string[];
};

export type ModelDiff = {
	readonly fromRef?: string;
	readonly layers: {
		readonly domain: number;
		readonly application: number;
		readonly boundaries: number;
		readonly infrastructure: number;
	};
	readonly changes: readonly ModelChange[];
	readonly implementationQueue: readonly string[];
	readonly introducedContractBoundaries?: readonly ContractBoundaryWarning[];
};

function posixRel(root: string, file: string): string {
	return relative(root, file).split("\\").join("/");
}

function normalizeWhitespace(text: string): string {
	return text.replace(/\s+/gu, " ").trim();
}

function dedentSource(text: string, maxChars = 6000): string {
	const rawLines = text
		.replace(/\r\n/gu, "\n")
		.replace(/\t/gu, "  ")
		.split("\n");
	// Strip leading/trailing empty lines.
	while (rawLines.length > 0 && rawLines[0]?.trim() === "") rawLines.shift();
	while (rawLines.length > 0 && rawLines[rawLines.length - 1]?.trim() === "") {
		rawLines.pop();
	}
	// Compute smallest common indent across lines after the first (since line 0 may start mid-line).
	let minIndent = Number.POSITIVE_INFINITY;
	for (let i = 1; i < rawLines.length; i++) {
		const line = rawLines[i] ?? "";
		if (line.trim() === "") continue;
		const indent = line.match(/^ */u)?.[0].length ?? 0;
		if (indent < minIndent) minIndent = indent;
	}
	const out = rawLines
		.map((line, i) => {
			if (i === 0) return line.trimStart();
			if (!Number.isFinite(minIndent) || minIndent === 0) return line;
			return line.slice(
				Math.min(minIndent, line.match(/^ */u)?.[0].length ?? 0),
			);
		})
		.join("\n")
		.trimEnd();
	if (out.length > maxChars) {
		return `${out.slice(0, maxChars).trimEnd()}\n// ... (truncated)`;
	}
	return out;
}

function sha256Short(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

function jsDocOf(node: ts.Node | undefined): string | undefined {
	if (!node) return undefined;
	const candidates: ts.Node[] = [node];
	if (ts.isVariableDeclaration(node) && node.parent?.parent) {
		candidates.push(node.parent.parent);
	}
	for (const candidate of candidates) {
		const tags = ts.getJSDocCommentsAndTags(candidate);
		const parts: string[] = [];
		for (const item of tags) {
			if (ts.isJSDoc(item) && item.comment) {
				const text = ts.getTextOfJSDocComment(item.comment);
				if (text?.trim()) parts.push(text.trim());
			}
		}
		if (parts.length > 0) return parts.join("\n");
	}
	// Fallback: inspect leading /** ... */ comment text directly.
	const source = node.getSourceFile();
	for (const candidate of candidates) {
		const ranges = ts.getLeadingCommentRanges(source.text, candidate.pos);
		if (!ranges) continue;
		for (let index = ranges.length - 1; index >= 0; index--) {
			const range = ranges[index];
			if (!range) continue;
			const raw = source.text.slice(range.pos, range.end);
			if (!raw.startsWith("/**")) continue;
			const cleaned = raw
				.replace(/^\/\*\*/u, "")
				.replace(/\*\/$/u, "")
				.split("\n")
				.map((line) => line.replace(/^\s*\*\s?/u, "").trimEnd())
				.join("\n")
				.trim();
			if (cleaned) return cleaned;
		}
	}
	return undefined;
}

function declarationNodeForCall(call: ts.CallExpression): ts.Node {
	let current: ts.Node = call;
	while (
		ts.isParenthesizedExpression(current.parent) ||
		ts.isAsExpression(current.parent) ||
		ts.isSatisfiesExpression(current.parent)
	) {
		current = current.parent;
	}
	if (ts.isVariableDeclaration(current.parent)) return current.parent;
	if (ts.isExportAssignment(current.parent)) return current.parent;
	return call;
}

function formatType(
	checker: ts.TypeChecker,
	type: ts.Type,
	enclosing?: ts.Node,
): string {
	return checker.typeToString(
		type,
		enclosing,
		ts.TypeFormatFlags.NoTruncation |
			ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope,
	);
}

function resolveStaticInit(
	checker: ts.TypeChecker,
	expr: ts.Expression,
	seen = new Set<ts.Node>(),
): ts.Expression {
	if (seen.has(expr)) return expr;
	seen.add(expr);
	if (
		ts.isParenthesizedExpression(expr) ||
		ts.isAsExpression(expr) ||
		ts.isSatisfiesExpression(expr)
	) {
		return resolveStaticInit(checker, expr.expression, seen);
	}
	if (ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr)) {
		const decl = symbolAt(checker, expr)?.valueDeclaration;
		if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
			return resolveStaticInit(checker, decl.initializer, seen);
		}
	}
	return expr;
}

function standardTypesOf(
	checker: ts.TypeChecker,
	type: ts.Type,
): { readonly input?: ts.Type; readonly output?: ts.Type } | undefined {
	const standardSym = type.getProperty("~standard");
	if (!standardSym) return undefined;
	const standardType = checker.getTypeOfSymbol(standardSym);
	const typesSym = standardType.getProperty("types");
	if (!typesSym) return undefined;
	const rawTypes = checker.getTypeOfSymbol(typesSym);
	const present = rawTypes.isUnion()
		? rawTypes.types.find((t) => !(t.flags & ts.TypeFlags.Undefined))
		: rawTypes;
	if (!present) return undefined;
	const inputSym = present.getProperty("input");
	const outputSym = present.getProperty("output");
	return {
		...(inputSym ? { input: checker.getTypeOfSymbol(inputSym) } : {}),
		...(outputSym ? { output: checker.getTypeOfSymbol(outputSym) } : {}),
	};
}

function isVoidOrUndefined(type: ts.Type): boolean {
	if (type.flags & (ts.TypeFlags.Void | ts.TypeFlags.Undefined)) return true;
	if (type.isUnion()) {
		return type.types.every((t) => isVoidOrUndefined(t));
	}
	return false;
}

function unwrapOutcomeType(
	checker: ts.TypeChecker,
	type: ts.Type,
): ts.Type | undefined {
	const members = type.isUnion() ? type.types : [type];
	const okMembers: ts.Type[] = [];
	let sawOutcome = false;
	for (const member of members) {
		const okProp = member.getProperty("ok");
		if (!okProp) continue;
		const okType = checker.getTypeOfSymbol(okProp);
		if (!(okType.flags & ts.TypeFlags.BooleanLiteral)) continue;
		sawOutcome = true;
		if ((okType as { intrinsicName?: string }).intrinsicName === "true") {
			const valProp = member.getProperty("value");
			if (valProp) {
				const valType = checker.getTypeOfSymbol(valProp);
				if (!(valType.flags & ts.TypeFlags.Never)) okMembers.push(valType);
			}
		}
	}
	if (!sawOutcome) return type;
	if (okMembers.length === 0) return undefined;
	if (okMembers.length === 1) return okMembers[0];
	return type;
}

function isLocalSource(root: string, fileName: string): boolean {
	const resolved = resolve(fileName);
	const normalizedRoot = resolve(root);
	return (
		resolved.startsWith(`${normalizedRoot}${sep}`) &&
		!resolved.includes(`${sep}node_modules${sep}`) &&
		!resolved.includes(`${sep}.telos${sep}`)
	);
}

/** Discover all non-test `.ts` files inside `domain/` directories under the application root. */
function discoverDomainFiles(root: string): string[] {
	const found: string[] = [];
	const walk = (directory: string, inDomain: boolean): void => {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			if (
				entry.name === "node_modules" ||
				entry.name === ".telos" ||
				entry.name === ".git" ||
				entry.name === "dist" ||
				entry.name === "web"
			)
				continue;
			const full = join(directory, entry.name);
			if (entry.isDirectory()) {
				walk(full, inDomain || entry.name === "domain");
			} else if (
				inDomain &&
				entry.isFile() &&
				entry.name.endsWith(".ts") &&
				!entry.name.endsWith(".test.ts") &&
				!entry.name.endsWith(".d.ts")
			) {
				found.push(full);
			}
		}
	};
	walk(root, false);
	return found.sort();
}

function collectTransitiveTypeDeclarations(
	root: string,
	checker: ts.TypeChecker,
	seedTypes: readonly ts.Type[],
): Set<ts.Declaration> {
	const found = new Set<ts.Declaration>();
	const seenTypes = new Set<ts.Type>();

	const visitType = (type: ts.Type): void => {
		if (seenTypes.has(type)) return;
		seenTypes.add(type);
		const symbols = [type.aliasSymbol, type.getSymbol()].filter(
			(s): s is ts.Symbol => Boolean(s),
		);
		for (const sym of symbols) {
			for (const decl of sym.declarations ?? []) {
				const source = decl.getSourceFile();
				if (
					!source.isDeclarationFile &&
					isLocalSource(root, source.fileName) &&
					(ts.isInterfaceDeclaration(decl) ||
						ts.isTypeAliasDeclaration(decl) ||
						ts.isEnumDeclaration(decl))
				) {
					found.add(decl);
				}
			}
		}
		if (type.isUnionOrIntersection()) {
			for (const part of type.types) visitType(part);
			return;
		}
		if (type.aliasTypeArguments) {
			for (const arg of type.aliasTypeArguments) visitType(arg);
		}
		if (type.flags & ts.TypeFlags.Object) {
			const obj = type as ts.ObjectType;
			if (obj.objectFlags & ts.ObjectFlags.Reference) {
				for (const arg of checker.getTypeArguments(type as ts.TypeReference)) {
					visitType(arg);
				}
			}
			for (const prop of type.getProperties()) {
				const propDecl = prop.valueDeclaration ?? prop.declarations?.[0];
				if (propDecl && !isLocalSource(root, propDecl.getSourceFile().fileName))
					continue;
				visitType(
					propDecl
						? checker.getTypeOfSymbolAtLocation(prop, propDecl)
						: checker.getTypeOfSymbol(prop),
				);
			}
			for (const sig of type.getCallSignatures()) {
				for (const param of sig.getParameters()) {
					visitType(checker.getTypeOfSymbol(param));
				}
				visitType(checker.getReturnTypeOfSignature(sig));
			}
		}
	};

	for (const seed of seedTypes) visitType(seed);
	return found;
}

function isExported(node: ts.Node): boolean {
	if (!ts.canHaveModifiers(node)) return false;
	return Boolean(
		ts
			.getModifiers(node)
			?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword),
	);
}

function inferModuleForFile(
	relFile: string,
	modules: readonly { readonly name: string; readonly file: string }[],
): string | undefined {
	for (const mod of modules) {
		const dir = mod.file.includes("/")
			? mod.file.slice(0, mod.file.lastIndexOf("/") + 1)
			: "";
		if (dir && relFile.startsWith(dir)) return mod.name;
	}
	return undefined;
}

function extractDomainSymbols(
	root: string,
	program: ts.Program,
	manifest: ApplicationManifest,
	seedTypes: readonly ts.Type[],
): readonly ModelDomainSymbol[] {
	const checker = program.getTypeChecker();
	const symbols = new Map<string, ModelDomainSymbol>();

	const addDecl = (decl: ts.Declaration): void => {
		const source = decl.getSourceFile();
		if (!isLocalSource(root, source.fileName)) return;
		const relFile = posixRel(root, source.fileName);
		const mod = inferModuleForFile(relFile, manifest.modules);
		const line =
			source.getLineAndCharacterOfPosition(decl.getStart(source)).line + 1;

		if (
			ts.isInterfaceDeclaration(decl) ||
			ts.isTypeAliasDeclaration(decl) ||
			ts.isEnumDeclaration(decl)
		) {
			const name = decl.name.text;
			const key = `${relFile}:${name}`;
			if (symbols.has(key)) return;
			const kind = ts.isInterfaceDeclaration(decl)
				? "interface"
				: ts.isEnumDeclaration(decl)
					? "enum"
					: "type";
			const doc = jsDocOf(decl);
			symbols.set(key, {
				name,
				kind,
				...(mod ? { module: mod } : {}),
				file: relFile,
				line,
				...(doc ? { description: doc } : {}),
				definition: normalizeWhitespace(
					decl.getText(source).replace(/^export\s+/u, ""),
				),
			});
			return;
		}
		if (ts.isFunctionDeclaration(decl) && decl.name && decl.body) {
			const name = decl.name.text;
			const key = `${relFile}:${name}`;
			if (symbols.has(key)) return;
			const headerEnd = decl.body.getStart(source);
			const sigText = normalizeWhitespace(
				source.text
					.slice(decl.getStart(source), headerEnd)
					.replace(/^export\s+/u, ""),
			);
			const bodyHash = sha256Short(
				normalizeWhitespace(decl.body.getText(source)),
			);
			const bodySource = dedentSource(
				decl.getText(source).replace(/^export\s+/u, ""),
			);
			const doc = jsDocOf(decl);
			symbols.set(key, {
				name,
				kind: "function",
				...(mod ? { module: mod } : {}),
				file: relFile,
				line,
				...(doc ? { description: doc } : {}),
				definition: sigText,
				bodyHash,
				bodySource,
			});
		}
	};

	// 1. Transitive type declarations referenced by public endpoints & ports.
	for (const decl of collectTransitiveTypeDeclarations(
		root,
		checker,
		seedTypes,
	)) {
		addDecl(decl);
	}

	// 2. All exported types and pure rule functions in `**/domain/*.ts`.
	for (const file of discoverDomainFiles(root)) {
		const source = program.getSourceFile(file);
		if (!source) continue;
		for (const statement of source.statements) {
			if (!isExported(statement)) continue;
			if (
				ts.isInterfaceDeclaration(statement) ||
				ts.isTypeAliasDeclaration(statement) ||
				ts.isEnumDeclaration(statement) ||
				ts.isFunctionDeclaration(statement)
			) {
				addDecl(statement);
			} else if (ts.isVariableStatement(statement)) {
				for (const decl of statement.declarationList.declarations) {
					if (
						ts.isIdentifier(decl.name) &&
						decl.initializer &&
						(ts.isArrowFunction(decl.initializer) ||
							ts.isFunctionExpression(decl.initializer))
					) {
						const relFile = posixRel(root, source.fileName);
						const name = decl.name.text;
						const key = `${relFile}:${name}`;
						if (symbols.has(key)) continue;
						const mod = inferModuleForFile(relFile, manifest.modules);
						const line =
							source.getLineAndCharacterOfPosition(decl.getStart(source)).line +
							1;
						const sig = checker.getSignaturesOfType(
							checker.getTypeAtLocation(decl.initializer),
							ts.SignatureKind.Call,
						)[0];
						const definition = sig
							? `function ${name}${checker.signatureToString(sig)}`
							: `const ${name}`;
						const bodyHash = sha256Short(
							normalizeWhitespace(decl.initializer.body.getText(source)),
						);
						const bodySource = dedentSource(decl.getText(source));
						const doc = jsDocOf(decl);
						symbols.set(key, {
							name,
							kind: "function",
							...(mod ? { module: mod } : {}),
							file: relFile,
							line,
							...(doc ? { description: doc } : {}),
							definition,
							bodyHash,
							bodySource,
						});
					}
				}
			}
		}
	}

	return [...symbols.values()].sort(
		(a, b) =>
			a.file.localeCompare(b.file) ||
			a.line - b.line ||
			a.name.localeCompare(b.name),
	);
}

function buildClientSymbolMap(
	program: ts.Program,
	manifest: ApplicationManifest,
): Map<ts.Symbol, string> {
	const checker = program.getTypeChecker();
	const map = new Map<ts.Symbol, string>();
	for (const source of program.getSourceFiles()) {
		if (!source.fileName.replaceAll("\\", "/").endsWith("/~telos/clients.ts"))
			continue;
		const fileSym = checker.getSymbolAtLocation(source);
		if (!fileSym) continue;
		for (const moduleExport of checker.getExportsOfModule(fileSym)) {
			const type = checker.getTypeOfSymbolAtLocation(moduleExport, source);
			for (const prop of type.getProperties()) {
				const api = manifest.apis.find(
					(entry) =>
						entry.module.replace(/[^A-Za-z0-9_]/gu, "_") ===
							moduleExport.name && entry.name === prop.name,
				);
				if (api) map.set(prop, api.address);
			}
		}
	}
	return map;
}

function extractBehaviorTests(
	root: string,
	program: ts.Program,
	manifest: ApplicationManifest,
	behaviorFiles: readonly string[],
): readonly ModelBehaviorTest[] {
	const checker = program.getTypeChecker();
	const clientMap = buildClientSymbolMap(program, manifest);
	const out: ModelBehaviorTest[] = [];

	for (const fullFile of behaviorFiles) {
		const source = program.getSourceFile(fullFile);
		if (!source) continue;
		const cases: ModelBehaviorCase[] = [];

		const collectEndpoints = (rootNode: ts.Node): string[] => {
			const hit = new Set<string>();
			walkValueDependencies(
				program,
				[{ node: rootNode, label: "behavior" }],
				(node) => {
					if (ts.isPropertyAccessExpression(node) || ts.isIdentifier(node)) {
						const sym = symbolAt(checker, node);
						const addr = sym ? clientMap.get(sym) : undefined;
						if (addr) hit.add(addr);
					}
					return undefined;
				},
			);
			return [...hit].sort();
		};

		const visit = (node: ts.Node): void => {
			if (
				ts.isCallExpression(node) &&
				ts.isIdentifier(node.expression) &&
				(node.expression.text === "it" || node.expression.text === "test") &&
				node.arguments[0] &&
				ts.isStringLiteralLike(node.arguments[0]) &&
				node.arguments[1]
			) {
				const line =
					source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
				cases.push({
					name: node.arguments[0].text,
					line,
					endpoints: collectEndpoints(node.arguments[1]),
				});
			}
			ts.forEachChild(node, visit);
		};
		visit(source);

		out.push({
			file: posixRel(root, fullFile),
			cases,
		});
	}

	return out;
}

function memberAccess(
	node: ts.Expression,
): { readonly receiver: ts.Expression; readonly name: string } | undefined {
	if (ts.isPropertyAccessExpression(node))
		return { receiver: node.expression, name: node.name.text };
	if (
		ts.isElementAccessExpression(node) &&
		ts.isStringLiteralLike(node.argumentExpression)
	)
		return { receiver: node.expression, name: node.argumentExpression.text };
	return undefined;
}

type HandlerMeta = {
	readonly hash: string;
	readonly file: string;
	readonly line: number;
	readonly source: string;
};

function extractObservedFlows(
	program: ts.Program,
	manifest: ApplicationManifest,
	root: string,
	domainFiles: readonly string[],
): {
	readonly byAddress: ReadonlyMap<string, ModelObservedFlows>;
	readonly handlerDocs: ReadonlyMap<string, string>;
	readonly handlerMeta: ReadonlyMap<string, HandlerMeta>;
} {
	const checker = program.getTypeChecker();
	const clientMap = buildClientSymbolMap(program, manifest);
	const domainFileSet = new Set(domainFiles.map((f) => resolve(f)));
	const byAddress = new Map<string, ModelObservedFlows>();
	const handlerDocs = new Map<string, string>();
	const handlerMeta = new Map<string, HandlerMeta>();

	const nameArgOf = (call: ts.CallExpression): string | undefined => {
		const arg = call.arguments[0];
		if (!arg) return undefined;
		try {
			const val = literalValue(arg, "resource name");
			return typeof val === "string" ? val : undefined;
		} catch {
			return undefined;
		}
	};

	const walkScope = (
		rootNode: ts.Node,
		label: string,
		selfCall: ts.CallExpression,
	): {
		readonly calls: Set<string>;
		readonly enqueues: Set<string>;
		readonly ports: Set<string>;
		readonly repositories: Set<string>;
		readonly repositoryMethods: Set<string>;
		readonly readers: Set<string>;
		readonly domainSymbols: Set<string>;
		readonly unitOfWork: ModelUnitOfWorkSpan[];
	} => {
		const calls = new Set<string>();
		const enqueues = new Set<string>();
		const ports = new Set<string>();
		const repositories = new Set<string>();
		const repositoryMethods = new Set<string>();
		const readers = new Set<string>();
		const domainSymbols = new Set<string>();
		const unitOfWork: ModelUnitOfWorkSpan[] = [];

		walkValueDependencies(program, [{ node: rootNode, label }], (node) => {
			if (
				ts.isCallExpression(node) &&
				factoryOf(program, node) === "api" &&
				node !== selfCall
			) {
				return false;
			}
			// Track direct references to exported pure rules / symbols in `**/domain/*.ts`.
			if (
				ts.isIdentifier(node) &&
				!(
					ts.isPropertyAccessExpression(node.parent) &&
					node.parent.name === node
				)
			) {
				const sym = symbolAt(checker, node);
				const decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
				if (
					sym &&
					decl &&
					domainFileSet.has(resolve(decl.getSourceFile().fileName))
				) {
					if (
						ts.isFunctionDeclaration(decl) ||
						ts.isVariableDeclaration(decl)
					) {
						domainSymbols.add(sym.name);
					}
				}
			}
			if (ts.isCallExpression(node)) {
				const factory = factoryOf(program, node);
				if (factory === "port") {
					const name = nameArgOf(node);
					if (name) ports.add(name);
					return false;
				}
				if (factory === "repository") {
					const name = nameArgOf(node);
					if (name) repositories.add(name);
					return false;
				}
				if (factory === "reader") {
					const name = nameArgOf(node);
					if (name) readers.add(name);
					return false;
				}
				const target = resolveStaticInit(checker, node.expression);
				const access = memberAccess(target);
				if (access) {
					const receiver = resolveStaticInit(checker, access.receiver);
					if (
						access.name === "unitOfWork" &&
						ts.isCallExpression(receiver) &&
						factoryOf(program, receiver) === "database"
					) {
						const dbName = nameArgOf(receiver) ?? "database";
						const callback = node.arguments[node.arguments.length - 1];
						if (callback) {
							const inner = walkScope(
								callback,
								`${label}.unitOfWork`,
								selfCall,
							);
							unitOfWork.push({
								database: dbName,
								repositories: [...inner.repositories].sort(),
								enqueues: [...inner.enqueues].sort(),
							});
							for (const c of inner.calls) calls.add(c);
							for (const e of inner.enqueues) enqueues.add(e);
							for (const p of inner.ports) ports.add(p);
							for (const r of inner.repositories) repositories.add(r);
							for (const rm of inner.repositoryMethods)
								repositoryMethods.add(rm);
							for (const rd of inner.readers) readers.add(rd);
							for (const d of inner.domainSymbols) domainSymbols.add(d);
						}
						return false;
					}
					if (access.name === "enqueue") {
						const targetSym = symbolAt(checker, receiver);
						const addr = targetSym ? clientMap.get(targetSym) : undefined;
						if (addr) {
							enqueues.add(addr);
							return false;
						}
					}
					if (
						ts.isCallExpression(receiver) &&
						factoryOf(program, receiver) === "port"
					) {
						const name = nameArgOf(receiver);
						if (name) ports.add(name);
					}
					if (
						ts.isCallExpression(receiver) &&
						factoryOf(program, receiver) === "repository"
					) {
						const name = nameArgOf(receiver);
						if (name) {
							repositories.add(name);
							repositoryMethods.add(`${name}.${access.name}`);
						}
					}
					if (
						ts.isCallExpression(receiver) &&
						factoryOf(program, receiver) === "reader"
					) {
						const name = nameArgOf(receiver);
						if (name) readers.add(name);
					}
				}
				const directSym = symbolAt(checker, target);
				const directAddr = directSym ? clientMap.get(directSym) : undefined;
				if (directAddr) {
					calls.add(directAddr);
					return false;
				}
			}
			return undefined;
		});

		return {
			calls,
			enqueues,
			ports,
			repositories,
			repositoryMethods,
			readers,
			domainSymbols,
			unitOfWork,
		};
	};

	for (const api of manifest.apis) {
		if (api.unimplemented) continue;
		const fullFile = resolve(root, api.file);
		const apiCall = findExportedCall(program, fullFile, api.exportName, "api");
		const handlerNode = apiCall?.arguments.at(-1);
		if (!apiCall || !handlerNode) continue;

		// Capture handler-level JSDoc fallback (e.g. JSDoc on `export const handlePlaceOrder = ...`).
		const handlerSym = symbolAt(checker, handlerNode);
		const handlerDecl =
			handlerSym?.valueDeclaration ?? handlerSym?.declarations?.[0];
		const doc = jsDocOf(handlerDecl) ?? jsDocOf(handlerNode);
		if (doc) handlerDocs.set(api.address, doc);
		const hashSource = handlerDecl ?? handlerNode;
		try {
			const sf = hashSource.getSourceFile();
			const rawText = hashSource.getText(sf);
			const line =
				sf.getLineAndCharacterOfPosition(hashSource.getStart(sf)).line + 1;
			handlerMeta.set(api.address, {
				hash: sha256Short(normalizeWhitespace(rawText)),
				file: posixRel(root, sf.fileName),
				line,
				source: dedentSource(rawText),
			});
		} catch {
			// Skip if synthetic or unparseable node.
		}

		const result = walkScope(handlerNode, api.address, apiCall);
		if (
			result.calls.size > 0 ||
			result.enqueues.size > 0 ||
			result.ports.size > 0 ||
			result.repositories.size > 0 ||
			result.repositoryMethods.size > 0 ||
			result.readers.size > 0 ||
			result.domainSymbols.size > 0 ||
			result.unitOfWork.length > 0
		) {
			byAddress.set(api.address, {
				calls: [...result.calls].sort(),
				enqueues: [...result.enqueues].sort(),
				ports: [...result.ports].sort(),
				...(result.repositories.size > 0
					? { repositories: [...result.repositories].sort() }
					: {}),
				...(result.repositoryMethods.size > 0
					? { repositoryMethods: [...result.repositoryMethods].sort() }
					: {}),
				...(result.readers.size > 0
					? { readers: [...result.readers].sort() }
					: {}),
				...(result.domainSymbols.size > 0
					? { domainSymbols: [...result.domainSymbols].sort() }
					: {}),
				unitOfWork: result.unitOfWork,
			});
		}
	}

	return { byAddress, handlerDocs, handlerMeta };
}

/** Extract method definitions from a `repository(...)` or `reader(...)` file for method-level diffing. */
function extractInfraMethods(fullFile: string): readonly ModelInfraMethod[] {
	if (!existsSync(fullFile)) return [];
	let text: string;
	try {
		text = readFileSync(fullFile, "utf8");
	} catch {
		return [];
	}
	const sf = ts.createSourceFile(fullFile, text, ts.ScriptTarget.Latest, true);
	const methods: ModelInfraMethod[] = [];
	const visit = (node: ts.Node): void => {
		if (
			ts.isPropertyAssignment(node) &&
			ts.isIdentifier(node.name) &&
			node.name.text === "methods"
		) {
			let body: ts.Node = node.initializer;
			if (ts.isArrowFunction(body) || ts.isFunctionExpression(body)) {
				body = body.body;
			}
			while (ts.isParenthesizedExpression(body)) body = body.expression;
			if (ts.isBlock(body)) {
				const ret = body.statements.find((s) => ts.isReturnStatement(s));
				if (ret && ts.isReturnStatement(ret) && ret.expression) {
					body = ret.expression;
					while (ts.isParenthesizedExpression(body)) body = body.expression;
				}
			}
			if (ts.isObjectLiteralExpression(body)) {
				for (const prop of body.properties) {
					if (
						(ts.isPropertyAssignment(prop) ||
							ts.isMethodDeclaration(prop) ||
							ts.isShorthandPropertyAssignment(prop)) &&
						(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
					) {
						const name = prop.name.text;
						const line =
							sf.getLineAndCharacterOfPosition(prop.getStart(sf)).line + 1;
						methods.push({
							name,
							line,
							source: dedentSource(prop.getText(sf)),
						});
					}
				}
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
	return methods.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Derive the complete, deterministic high-level domain model directly from
 * the TypeScript application. Works even when handlers, repositories, or port
 * adapters are broken or unimplemented mid-refactor.
 */
export function buildModel(
	root: string,
	options: CompileDesignOptions = {},
): ApplicationModel {
	root = resolve(root);
	const design = compileDesign(root, options);
	const { manifest } = design;
	const files = discoverFiles(root);
	const compilerOptions = loadCompilerOptions(root);
	const behaviorFiles = discoverBehaviorTests(root);
	const domainFiles = discoverDomainFiles(root);
	const endpointRoots = manifest.apis.map((api) => resolve(root, api.file));
	const designRoots = [
		files.app,
		...endpointRoots,
		...behaviorFiles,
		...domainFiles,
	];
	const { projected } = projectDesignSources(
		root,
		[files.app, ...endpointRoots, ...behaviorFiles],
		compilerOptions,
		false,
	);

	// Design program: safe even when handlers/adapters are broken.
	const designProgram = createApplicationProgram(
		root,
		[...new Set(designRoots)],
		compilerOptions,
		{ ...projected, ...design.generated },
		new Map(),
	);
	const checker = designProgram.getTypeChecker();

	// Real program: best-effort observation of handler flows, unitOfWork spans, and handler JSDoc.
	const realRoots = [
		files.app,
		...manifest.apis.map((api) => resolve(root, api.file)),
		...manifest.ports.map((port) => resolve(root, port.file)),
	];
	const realProgram = createApplicationProgram(
		root,
		[...new Set(realRoots)],
		compilerOptions,
		design.generated,
		new Map(),
	);
	const {
		byAddress: observedFlowsByAddress,
		handlerDocs,
		handlerMeta,
	} = extractObservedFlows(realProgram, manifest, root, domainFiles);

	const endpointStatusByAddress = new Map(
		design.endpoints.map((ep) => [ep.address, ep]),
	);
	const portStatusByName = new Map(design.ports.map((p) => [p.name, p]));
	const seedTypes: ts.Type[] = [];

	const endpointsByModule = new Map<string, ModelEndpoint[]>();
	for (const api of manifest.apis) {
		const status = endpointStatusByAddress.get(api.address);
		const fullFile = resolve(root, api.file);
		const apiCall = findExportedCall(
			designProgram,
			fullFile,
			api.exportName,
			"api",
		);
		const source = designProgram.getSourceFile(fullFile);
		const line =
			apiCall && source
				? source.getLineAndCharacterOfPosition(apiCall.getStart(source)).line +
					1
				: undefined;
		const apiDoc =
			(apiCall ? jsDocOf(declarationNodeForCall(apiCall)) : undefined) ??
			handlerDocs.get(api.address);

		let inputTypeStr: string | undefined;
		let inputSchemaSource: string | undefined;
		let inputSchemaFile: string | undefined;
		let inputSchemaLine: number | undefined;
		let outputTypeStr: string | undefined;

		if (apiCall?.arguments[0]) {
			const optionsNode = apiCall.arguments[0];
			const handlerNode = apiCall.arguments.at(-1);
			let optionEntries: Map<string, ts.Expression> | undefined;
			try {
				if (apiCall.arguments.length === 2)
					optionEntries = staticObjectEntries(
						checker,
						optionsNode,
						`API ${api.address} options`,
					);
			} catch {
				optionEntries = undefined;
			}
			const inputExpr = optionEntries?.get("input");
			if (inputExpr) {
				const schemaType = checker.getTypeAtLocation(inputExpr);
				const stdTypes = standardTypesOf(checker, schemaType);
				if (stdTypes?.input && !isVoidOrUndefined(stdTypes.input)) {
					seedTypes.push(stdTypes.input);
					inputTypeStr = formatType(checker, stdTypes.input, apiCall);
				}
				const isTypeHelper =
					isApiHelper(designProgram, inputExpr, "type") ||
					schemaType.symbol?.name === "TypeContract";
				if (!isTypeHelper) {
					const resolvedSchema = resolveStaticInit(checker, inputExpr);
					const schemaSf = resolvedSchema.getSourceFile();
					inputSchemaSource = dedentSource(resolvedSchema.getText(schemaSf));
					if (isLocalSource(root, schemaSf.fileName)) {
						inputSchemaFile = posixRel(root, schemaSf.fileName);
						inputSchemaLine =
							schemaSf.getLineAndCharacterOfPosition(
								resolvedSchema.getStart(schemaSf),
							).line + 1;
					}
				}
			} else if (handlerNode) {
				const sig = checker.getSignaturesOfType(
					checker.getTypeAtLocation(handlerNode),
					ts.SignatureKind.Call,
				)[0];
				const param = sig?.getParameters()[0];
				if (param) {
					const paramType = checker.getTypeOfSymbolAtLocation(
						param,
						param.valueDeclaration ?? handlerNode,
					);
					if (!isVoidOrUndefined(paramType)) {
						seedTypes.push(paramType);
						inputTypeStr = formatType(checker, paramType, apiCall);
					}
				}
			}

			const outputExpr = optionEntries?.get("output");
			if (outputExpr) {
				const outSchemaType = checker.getTypeAtLocation(outputExpr);
				const stdTypes = standardTypesOf(checker, outSchemaType);
				if (stdTypes?.output) {
					if (isVoidOrUndefined(stdTypes.output)) {
						outputTypeStr = "void";
					} else {
						seedTypes.push(stdTypes.output);
						outputTypeStr = formatType(checker, stdTypes.output, apiCall);
					}
				}
			} else if (handlerNode && api.mode !== "raw") {
				const sig = checker.getSignaturesOfType(
					checker.getTypeAtLocation(handlerNode),
					ts.SignatureKind.Call,
				)[0];
				if (sig) {
					const returned = checker.getReturnTypeOfSignature(sig);
					const awaited = checker.getAwaitedType(returned) ?? returned;
					const unwrapped = unwrapOutcomeType(checker, awaited);
					if (!unwrapped || isVoidOrUndefined(unwrapped)) {
						outputTypeStr = "void";
					} else {
						seedTypes.push(unwrapped);
						outputTypeStr = formatType(checker, unwrapped, apiCall);
					}
				}
			}
		}

		if (!inputTypeStr && api.request) inputTypeStr = tsTypeOf(api.request);
		if (!outputTypeStr && api.mode !== "raw") {
			outputTypeStr = api.response ? tsTypeOf(api.response) : "void";
		}

		const errors: ModelError[] = Object.entries(api.errors ?? {})
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([kind, spec]) => ({
				kind,
				...(api.expose ? { status: spec.status } : {}),
				...(spec.message ? { message: spec.message } : {}),
			}));

		const observed = observedFlowsByAddress.get(api.address);
		const meta = handlerMeta.get(api.address);
		const modelEndpoint: ModelEndpoint = {
			name: api.name,
			address: api.address,
			file: api.file,
			...(line !== undefined ? { line } : {}),
			mode: api.mode,
			...(apiDoc ? { description: apiDoc } : {}),
			...(inputTypeStr ? { inputType: inputTypeStr } : {}),
			...(inputSchemaSource ? { inputSchemaSource } : {}),
			...(inputSchemaFile ? { inputSchemaFile } : {}),
			...(inputSchemaLine !== undefined ? { inputSchemaLine } : {}),
			...(outputTypeStr ? { outputType: outputTypeStr } : {}),
			errors,
			expose: api.expose,
			...(api.expose && api.method && api.path
				? { http: { method: api.method, path: api.path } }
				: {}),
			...(api.httpPending ? { httpPending: true as const } : {}),
			...(api.background ? { background: api.background } : {}),
			...(api.idempotency ? { idempotency: api.idempotency } : {}),
			declaration: status?.declaration ?? "defined",
			implementation: status?.implementation ?? "ok",
			...(meta
				? {
						handlerHash: meta.hash,
						handlerFile: meta.file,
						handlerLine: meta.line,
						handlerSource: meta.source,
					}
				: {}),
			...(observed ? { observedFlows: observed } : {}),
		};
		const list = endpointsByModule.get(api.module) ?? [];
		list.push(modelEndpoint);
		endpointsByModule.set(api.module, list);
	}

	const portsByModule = new Map<string, ModelPort[]>();
	for (const port of manifest.ports) {
		const status = portStatusByName.get(port.name);
		const fullFile = resolve(root, port.file);
		const portCall = findExportedCall(
			designProgram,
			fullFile,
			port.exportName,
			"port",
		);
		const source = designProgram.getSourceFile(fullFile);
		const line =
			portCall && source
				? source.getLineAndCharacterOfPosition(portCall.getStart(source)).line +
					1
				: undefined;
		const portDoc = portCall
			? jsDocOf(declarationNodeForCall(portCall))
			: undefined;

		let interfaceType = "unknown";
		const methods: ModelPortMethod[] = [];
		if (portCall?.typeArguments?.[0]) {
			const ifaceType = checker.getTypeFromTypeNode(portCall.typeArguments[0]);
			seedTypes.push(ifaceType);
			interfaceType = formatType(checker, ifaceType, portCall);
			for (const prop of ifaceType.getProperties()) {
				const propDecl = prop.valueDeclaration ?? prop.declarations?.[0];
				const propType = propDecl
					? checker.getTypeOfSymbolAtLocation(prop, propDecl)
					: checker.getTypeOfSymbol(prop);
				const sig = checker.getSignaturesOfType(
					propType,
					ts.SignatureKind.Call,
				)[0];
				const sigStr = sig
					? `${prop.name}${checker.signatureToString(sig)}`
					: `${prop.name}: ${formatType(checker, propType, portCall)}`;
				const doc = jsDocOf(propDecl);
				methods.push({
					name: prop.name,
					signature: sigStr,
					...(doc ? { description: doc } : {}),
				});
			}
		}

		const modelPort: ModelPort = {
			name: port.name,
			...(port.module ? { module: port.module } : {}),
			file: port.file,
			...(line !== undefined ? { line } : {}),
			...(portDoc ? { description: portDoc } : {}),
			interfaceType,
			methods,
			declaration: status?.declaration ?? "defined",
			implementation: status?.implementation ?? "ok",
		};
		const modKey = port.module ?? "";
		const list = portsByModule.get(modKey) ?? [];
		list.push(modelPort);
		portsByModule.set(modKey, list);
	}

	const modules: ModelModule[] = manifest.modules.map((mod) => {
		const modSource = designProgram.getSourceFile(resolve(root, mod.file));
		let modDoc: string | undefined;
		if (modSource) {
			for (const stmt of modSource.statements) {
				if (ts.isExportAssignment(stmt)) {
					modDoc = jsDocOf(stmt);
					break;
				}
			}
		}
		const endpoints = endpointsByModule.get(mod.name) ?? [];
		const observedDeps = new Set<string>();
		for (const ep of endpoints) {
			for (const addr of [
				...(ep.observedFlows?.calls ?? []),
				...(ep.observedFlows?.enqueues ?? []),
			]) {
				const targetMod = addr.split(".")[0];
				if (targetMod && targetMod !== mod.name) observedDeps.add(targetMod);
			}
		}
		return {
			name: mod.name,
			file: mod.file,
			...(modDoc ? { description: modDoc } : {}),
			dependsOn: mod.dependsOn ?? [],
			observedDependencies: [...observedDeps].sort(),
			endpoints,
			ports: portsByModule.get(mod.name) ?? [],
		};
	});

	const domain = extractDomainSymbols(root, designProgram, manifest, seedTypes);
	const behaviorTests = extractBehaviorTests(
		root,
		designProgram,
		manifest,
		behaviorFiles,
	);

	const infrastructure: ModelInfraItem[] = [];
	const readInfraFile = (
		relFile: string,
	): { readonly hash: string; readonly source: string } | undefined => {
		const full = resolve(root, relFile);
		if (!existsSync(full)) return undefined;
		try {
			const raw = readFileSync(full, "utf8");
			return {
				hash: sha256Short(normalizeWhitespace(raw)),
				source: dedentSource(raw),
			};
		} catch {
			return undefined;
		}
	};
	for (const repo of manifest.repositories) {
		const info = readInfraFile(repo.file);
		const methods = extractInfraMethods(resolve(root, repo.file));
		infrastructure.push({
			kind: "repository",
			name: repo.name,
			...(repo.module ? { module: repo.module } : {}),
			file: repo.file,
			...(info ? { bodyHash: info.hash, bodySource: info.source } : {}),
			...(methods.length > 0 ? { methods } : {}),
		});
	}
	for (const reader of manifest.readers) {
		const info = readInfraFile(reader.file);
		const methods = extractInfraMethods(resolve(root, reader.file));
		infrastructure.push({
			kind: "reader",
			name: reader.name,
			...(reader.module ? { module: reader.module } : {}),
			file: reader.file,
			...(info ? { bodyHash: info.hash, bodySource: info.source } : {}),
			...(methods.length > 0 ? { methods } : {}),
		});
	}
	for (const db of manifest.databases) {
		const migDir = resolve(root, db.migrations);
		const migrations = existsSync(migDir)
			? readdirSync(migDir)
					.filter((f) => f.endsWith(".sql"))
					.sort()
			: [];
		const migrationSources = migrations
			.map((name) => {
				try {
					return {
						name,
						sql: dedentSource(readFileSync(join(migDir, name), "utf8"), 4000),
					};
				} catch {
					return undefined;
				}
			})
			.filter((x): x is { name: string; sql: string } => x !== undefined);
		infrastructure.push({
			kind: "database",
			name: db.name,
			...(db.module ? { module: db.module } : {}),
			file: db.file,
			migrations,
			...(migrationSources.length > 0 ? { migrationSources } : {}),
		});
	}
	infrastructure.sort((a, b) =>
		`${a.kind}:${a.name}`.localeCompare(`${b.kind}:${b.name}`),
	);

	return {
		version: 1,
		application: manifest.app.name,
		modules,
		domain,
		behaviorTests,
		compatibility: design.compatibility,
		contractBoundaries: design.contractBoundaries,
		infrastructure,
	};
}

function layerForChange(
	category: ModelChange["category"],
	field?: string,
): ArchitectureLayer {
	if (category === "domain") return "domain";
	if (category === "port" || category === "module") return "boundaries";
	if (category === "behavior_test") return "verification";
	if (category === "infrastructure") return "infrastructure";
	if (category === "endpoint" && field === "http") return "infrastructure";
	return "application";
}

function riskForChange(
	category: ModelChange["category"],
	kind: ModelChange["kind"],
	field?: string,
): ChangeRisk {
	if (field === "description") return "docs";
	if (category === "behavior_test")
		return kind === "removed" ? "behavior" : "additive";
	if (field === "migrations") return "migration";
	if (category === "port" || category === "module" || field === "ports") {
		return kind === "removed" ? "breaking" : "boundary";
	}
	if (kind === "removed") return "breaking";
	if (kind === "added") return "additive";
	if (
		field === "mode" ||
		field === "http" ||
		field === "inputType" ||
		field === "outputType"
	) {
		return "breaking";
	}
	if (
		field === "inputSchemaSource" ||
		field === "errors" ||
		field === "unitOfWork" ||
		field === "idempotency" ||
		field === "background" ||
		field === "calls" ||
		field === "enqueues" ||
		(category === "domain" && (field === "bodyHash" || field === "definition"))
	) {
		return "behavior";
	}
	return "logic";
}

function formatErrorsList(errors: readonly ModelError[]): string {
	return errors
		.map((e) => (e.status !== undefined ? `${e.kind} (${e.status})` : e.kind))
		.join("\n");
}

function formatUnitOfWorkList(spans: readonly ModelUnitOfWorkSpan[]): string {
	return spans
		.map((u) => {
			const parts: string[] = [];
			if (u.repositories.length > 0)
				parts.push(`repos: ${u.repositories.join(", ")}`);
			if (u.enqueues.length > 0)
				parts.push(`enqueues: ${u.enqueues.join(", ")}`);
			return `${u.database} (${parts.join(" · ") || "no writes"})`;
		})
		.join("\n");
}

function formatIdempotency(
	idem: { readonly key: string; readonly operation: string } | undefined,
): string | undefined {
	if (!idem) return undefined;
	return `key: ${idem.key}\noperation: ${idem.operation}`;
}

function formatBackground(
	bg: BackgroundOptions | undefined,
): string | undefined {
	if (!bg) return undefined;
	const parts: string[] = [];
	if (bg.mode) parts.push(`mode: ${bg.mode}`);
	if (bg.maxAttempts !== undefined)
		parts.push(`maxAttempts: ${bg.maxAttempts}`);
	return parts.join("\n") || "enabled";
}

/**
 * Semantically diff two domain models, surfacing structural contracts,
 * Zod refinements, pure domain rule diffs, observed orchestration flows,
 * repository method diffs, and migrations — classified by Clean Architecture
 * layer and reviewer risk, without exposing internal hashes.
 */
export function diffModels(
	before: ApplicationModel,
	after: ApplicationModel,
	fromRef?: string,
): ModelDiff {
	const changes: ModelChange[] = [];
	const queue = new Set<string>();

	const record = (
		change: Omit<ModelChange, "layer" | "risk"> & {
			readonly risk?: ChangeRisk;
		},
	): void => {
		const withMeta: ModelChange = {
			...change,
			layer: layerForChange(change.category, change.field),
			risk:
				change.risk ??
				riskForChange(change.category, change.kind, change.field),
		};
		changes.push(withMeta);
		if (withMeta.requiresImplementationReview) queue.add(withMeta.target);
	};

	// Build compiler-backed reverse-dependency maps so Layer 1 & Layer 4 changes
	// immediately tell the reviewer which endpoints call them.
	const allAfterEndpoints = after.modules.flatMap((m) => m.endpoints);
	const endpointsByDomain = new Map<string, Set<string>>();
	const endpointsByRepo = new Map<string, Set<string>>();
	const endpointsByRepoMethod = new Map<string, Set<string>>();
	const endpointsByReader = new Map<string, Set<string>>();
	const endpointsByPort = new Map<string, Set<string>>();
	const addRef = (map: Map<string, Set<string>>, key: string, addr: string) => {
		const set = map.get(key) ?? new Set<string>();
		set.add(addr);
		map.set(key, set);
	};
	for (const ep of allAfterEndpoints) {
		for (const sym of ep.observedFlows?.domainSymbols ?? []) {
			addRef(endpointsByDomain, sym, ep.address);
		}
		for (const repo of ep.observedFlows?.repositories ?? []) {
			addRef(endpointsByRepo, repo, ep.address);
		}
		for (const rm of ep.observedFlows?.repositoryMethods ?? []) {
			addRef(endpointsByRepoMethod, rm, ep.address);
		}
		for (const rd of ep.observedFlows?.readers ?? []) {
			addRef(endpointsByReader, rd, ep.address);
		}
		for (const uow of ep.observedFlows?.unitOfWork ?? []) {
			for (const repo of uow.repositories) {
				addRef(endpointsByRepo, repo, ep.address);
			}
		}
		for (const port of ep.observedFlows?.ports ?? []) {
			addRef(endpointsByPort, port, ep.address);
		}
		// Also attribute type-level references for domain interfaces/types.
		const typeHay = `${ep.inputType ?? ""} ${ep.outputType ?? ""}`;
		for (const sym of after.domain) {
			if (
				sym.kind !== "function" &&
				new RegExp(`\\b${sym.name}\\b`, "u").test(typeHay)
			) {
				addRef(endpointsByDomain, sym.name, ep.address);
			}
		}
	}
	const sortedRefs = (
		map: Map<string, Set<string>>,
		key: string,
	): readonly string[] | undefined => {
		const set = map.get(key);
		return set && set.size > 0 ? [...set].sort() : undefined;
	};

	const beforeModules = new Map(before.modules.map((m) => [m.name, m]));
	const afterModules = new Map(after.modules.map((m) => [m.name, m]));

	for (const mod of after.modules) {
		const prev = beforeModules.get(mod.name);
		if (!prev) {
			record({
				category: "module",
				kind: "added",
				target: `module:${mod.name}`,
				file: mod.file,
				summary: `Added module "${mod.name}".`,
				requiresImplementationReview: true,
			});
			continue;
		}
		if (JSON.stringify(prev.dependsOn) !== JSON.stringify(mod.dependsOn)) {
			record({
				category: "module",
				kind: "changed",
				target: `module:${mod.name}`,
				field: "dependsOn",
				file: mod.file,
				summary: `Module "${mod.name}" declared dependencies changed.`,
				requiresImplementationReview: true,
				before: prev.dependsOn.join("\n"),
				after: mod.dependsOn.join("\n"),
				format: "list",
			});
		}
		if (
			JSON.stringify(prev.observedDependencies) !==
			JSON.stringify(mod.observedDependencies)
		) {
			record({
				category: "module",
				kind: "changed",
				target: `module:${mod.name}`,
				field: "observedDependencies",
				file: mod.file,
				summary: `Module "${mod.name}" cross-module calls changed.`,
				requiresImplementationReview: true,
				before: prev.observedDependencies.join("\n"),
				after: mod.observedDependencies.join("\n"),
				format: "list",
			});
		}
	}
	for (const mod of before.modules) {
		if (!afterModules.has(mod.name)) {
			record({
				category: "module",
				kind: "removed",
				target: `module:${mod.name}`,
				file: mod.file,
				summary: `Removed module "${mod.name}".`,
				requiresImplementationReview: true,
			});
		}
	}

	const beforeEndpoints = new Map(
		before.modules.flatMap((m) => m.endpoints.map((e) => [e.address, e])),
	);
	const afterEndpoints = new Map(
		after.modules.flatMap((m) => m.endpoints.map((e) => [e.address, e])),
	);

	for (const [address, curr] of afterEndpoints) {
		const prev = beforeEndpoints.get(address);
		if (!prev) {
			if (curr.inputSchemaSource) {
				record({
					category: "endpoint",
					kind: "added",
					target: address,
					field: "inputSchemaSource",
					file: curr.inputSchemaFile ?? curr.file,
					...(curr.inputSchemaLine !== undefined
						? { line: curr.inputSchemaLine }
						: curr.line !== undefined
							? { line: curr.line }
							: {}),
					summary: `Added input validation schema for "${address}".`,
					requiresImplementationReview: true,
					after: curr.inputSchemaSource,
					format: "code",
				});
			}
			record({
				category: "endpoint",
				kind: "added",
				target: address,
				file: curr.handlerFile ?? curr.file,
				...(curr.handlerLine !== undefined
					? { line: curr.handlerLine }
					: curr.line !== undefined
						? { line: curr.line }
						: {}),
				summary: `Added ${curr.mode} use case "${address}".`,
				requiresImplementationReview: true,
				...(curr.handlerSource
					? { after: curr.handlerSource, format: "code" as const }
					: {}),
			});
			continue;
		}
		let flowChanged = false;
		const checkField = (
			field: string,
			prevVal: string | undefined,
			currVal: string | undefined,
			summary: string,
			opts: {
				readonly format?: "code" | "text" | "list";
				readonly risk?: ChangeRisk;
				readonly isFlow?: boolean;
				readonly file?: string;
				readonly line?: number;
			} = {},
		): void => {
			if (prevVal !== currVal) {
				if (opts.isFlow) flowChanged = true;
				const f = opts.file ?? curr.file;
				const l = opts.line ?? curr.line;
				record({
					category: "endpoint",
					kind: "changed",
					target: address,
					field,
					file: f,
					...(l !== undefined ? { line: l } : {}),
					summary,
					requiresImplementationReview: true,
					...(prevVal !== undefined ? { before: prevVal } : {}),
					...(currVal !== undefined ? { after: currVal } : {}),
					...(opts.format ? { format: opts.format } : {}),
					...(opts.risk ? { risk: opts.risk } : {}),
				});
			}
		};
		checkField(
			"mode",
			prev.mode,
			curr.mode,
			`Execution mode changed from ${prev.mode} to ${curr.mode}.`,
			{ format: "text" },
		);
		checkField(
			"inputType",
			prev.inputType,
			curr.inputType,
			`Input contract type changed.`,
			{ format: "code" },
		);
		checkField(
			"inputSchemaSource",
			prev.inputSchemaSource,
			curr.inputSchemaSource,
			`Input validation schema changed.`,
			{
				format: "code",
				...(curr.inputSchemaFile ? { file: curr.inputSchemaFile } : {}),
				...(curr.inputSchemaLine !== undefined
					? { line: curr.inputSchemaLine }
					: {}),
			},
		);
		checkField(
			"outputType",
			prev.outputType,
			curr.outputType,
			`Output contract type changed.`,
			{ format: "code" },
		);
		checkField(
			"errors",
			formatErrorsList(prev.errors),
			formatErrorsList(curr.errors),
			`Declared domain errors changed.`,
			{ format: "list" },
		);
		checkField(
			"description",
			prev.description,
			curr.description,
			`Behavioral intent documentation updated.`,
			{ format: "text", risk: "docs" },
		);
		checkField(
			"http",
			prev.http ? `${prev.http.method} ${prev.http.path}` : undefined,
			curr.http ? `${curr.http.method} ${curr.http.path}` : undefined,
			`HTTP route mapping changed.`,
			{ format: "text" },
		);
		checkField(
			"background",
			formatBackground(prev.background),
			formatBackground(curr.background),
			`Background job configuration changed.`,
			{ format: "list" },
		);
		checkField(
			"idempotency",
			formatIdempotency(prev.idempotency),
			formatIdempotency(curr.idempotency),
			!prev.idempotency && curr.idempotency
				? `Added idempotency guarantee (key: ${curr.idempotency.key}).`
				: prev.idempotency && !curr.idempotency
					? `Removed idempotency guarantee.`
					: `Idempotency contract changed.`,
			{
				format: "list",
				isFlow: true,
				...(curr.handlerFile ? { file: curr.handlerFile } : {}),
				...(curr.handlerLine !== undefined ? { line: curr.handlerLine } : {}),
				risk:
					!prev.idempotency && curr.idempotency
						? "additive"
						: prev.idempotency && !curr.idempotency
							? "breaking"
							: "behavior",
			},
		);
		checkField(
			"unitOfWork",
			formatUnitOfWorkList(prev.observedFlows?.unitOfWork ?? []),
			formatUnitOfWorkList(curr.observedFlows?.unitOfWork ?? []),
			`Transaction (unit of work) boundary changed.`,
			{
				format: "list",
				isFlow: true,
				...(curr.handlerFile ? { file: curr.handlerFile } : {}),
				...(curr.handlerLine !== undefined ? { line: curr.handlerLine } : {}),
			},
		);
		checkField(
			"calls",
			(prev.observedFlows?.calls ?? []).join("\n"),
			(curr.observedFlows?.calls ?? []).join("\n"),
			`Downstream endpoint calls changed.`,
			{
				format: "list",
				isFlow: true,
				...(curr.handlerFile ? { file: curr.handlerFile } : {}),
				...(curr.handlerLine !== undefined ? { line: curr.handlerLine } : {}),
			},
		);
		checkField(
			"enqueues",
			(prev.observedFlows?.enqueues ?? []).join("\n"),
			(curr.observedFlows?.enqueues ?? []).join("\n"),
			`Enqueued background jobs changed.`,
			{
				format: "list",
				isFlow: true,
				...(curr.handlerFile ? { file: curr.handlerFile } : {}),
				...(curr.handlerLine !== undefined ? { line: curr.handlerLine } : {}),
			},
		);
		checkField(
			"ports",
			(prev.observedFlows?.ports ?? []).join("\n"),
			(curr.observedFlows?.ports ?? []).join("\n"),
			`External port usage changed.`,
			{
				format: "list",
				isFlow: true,
				risk: "boundary",
				...(curr.handlerFile ? { file: curr.handlerFile } : {}),
				...(curr.handlerLine !== undefined ? { line: curr.handlerLine } : {}),
			},
		);
		const handlerChanged =
			(prev.handlerHash !== undefined &&
				curr.handlerHash !== undefined &&
				prev.handlerHash !== curr.handlerHash) ||
			(prev.handlerSource !== undefined &&
				curr.handlerSource !== undefined &&
				prev.handlerSource !== curr.handlerSource);
		if (handlerChanged) {
			record({
				category: "endpoint",
				kind: "changed",
				target: address,
				field: "handlerHash",
				file: curr.handlerFile ?? curr.file,
				...(curr.handlerLine !== undefined
					? { line: curr.handlerLine }
					: curr.line !== undefined
						? { line: curr.line }
						: {}),
				summary: flowChanged
					? `Handler orchestration logic updated alongside flow/transaction changes.`
					: `Internal handler logic updated (calls, ports, and transaction boundaries unchanged).`,
				requiresImplementationReview: false,
				...(prev.handlerSource !== undefined
					? { before: prev.handlerSource }
					: {}),
				...(curr.handlerSource !== undefined
					? { after: curr.handlerSource }
					: {}),
				format: "code",
			});
		}
	}
	for (const [address, prev] of beforeEndpoints) {
		if (!afterEndpoints.has(address)) {
			record({
				category: "endpoint",
				kind: "removed",
				target: address,
				file: prev.file,
				...(prev.line !== undefined ? { line: prev.line } : {}),
				summary: `Removed endpoint "${address}".`,
				requiresImplementationReview: true,
			});
		}
	}

	const beforePorts = new Map(
		before.modules.flatMap((m) => m.ports.map((p) => [p.name, p])),
	);
	const afterPorts = new Map(
		after.modules.flatMap((m) => m.ports.map((p) => [p.name, p])),
	);
	for (const [name, curr] of afterPorts) {
		const prev = beforePorts.get(name);
		const usedBy = sortedRefs(endpointsByPort, name);
		if (!prev) {
			record({
				category: "port",
				kind: "added",
				target: `port:${name}`,
				file: curr.file,
				...(curr.line !== undefined ? { line: curr.line } : {}),
				summary: `Added port "${name}" (${curr.interfaceType}).`,
				requiresImplementationReview: true,
				after: curr.methods.map((m) => m.signature).join("\n"),
				format: "list",
				...(usedBy ? { usedBy } : {}),
			});
			continue;
		}
		if (JSON.stringify(prev.methods) !== JSON.stringify(curr.methods)) {
			record({
				category: "port",
				kind: "changed",
				target: `port:${name}`,
				field: "methods",
				file: curr.file,
				...(curr.line !== undefined ? { line: curr.line } : {}),
				summary: `Port "${name}" interface contract changed.`,
				requiresImplementationReview: true,
				before: prev.methods.map((m) => m.signature).join("\n"),
				after: curr.methods.map((m) => m.signature).join("\n"),
				format: "list",
				...(usedBy ? { usedBy } : {}),
			});
		}
	}
	for (const [name, prev] of beforePorts) {
		if (!afterPorts.has(name)) {
			record({
				category: "port",
				kind: "removed",
				target: `port:${name}`,
				file: prev.file,
				...(prev.line !== undefined ? { line: prev.line } : {}),
				summary: `Removed port "${name}".`,
				requiresImplementationReview: true,
			});
		}
	}

	const domainKey = (s: ModelDomainSymbol) => `${s.file}:${s.name}`;
	const beforeDomain = new Map(before.domain.map((s) => [domainKey(s), s]));
	const afterDomain = new Map(after.domain.map((s) => [domainKey(s), s]));
	for (const [key, curr] of afterDomain) {
		const prev = beforeDomain.get(key);
		const target = `domain:${curr.name}`;
		const usedBy = sortedRefs(endpointsByDomain, curr.name);
		if (!prev) {
			record({
				category: "domain",
				kind: "added",
				target,
				file: curr.file,
				line: curr.line,
				summary: `Added domain ${curr.kind} "${curr.name}".`,
				requiresImplementationReview: true,
				after: curr.bodySource ?? curr.definition,
				format: "code",
				...(usedBy ? { usedBy } : {}),
			});
			continue;
		}
		if (prev.definition !== curr.definition) {
			record({
				category: "domain",
				kind: "changed",
				target,
				field: "definition",
				file: curr.file,
				line: curr.line,
				summary: `Domain ${curr.kind} "${curr.name}" definition changed.`,
				requiresImplementationReview: true,
				before: prev.definition,
				after: curr.definition,
				format: "code",
				...(usedBy ? { usedBy } : {}),
			});
		}
		const ruleChanged =
			prev.bodyHash !== curr.bodyHash ||
			(prev.bodySource !== undefined &&
				curr.bodySource !== undefined &&
				prev.bodySource !== curr.bodySource);
		if (ruleChanged) {
			record({
				category: "domain",
				kind: "changed",
				target,
				field: "bodyHash",
				file: curr.file,
				line: curr.line,
				summary: `Pure domain rule "${curr.name}" logic changed.`,
				requiresImplementationReview: true,
				...(prev.bodySource !== undefined ? { before: prev.bodySource } : {}),
				...(curr.bodySource !== undefined ? { after: curr.bodySource } : {}),
				format: "code",
				...(usedBy ? { usedBy } : {}),
			});
		}
		if (prev.description !== curr.description) {
			record({
				category: "domain",
				kind: "changed",
				target,
				field: "description",
				file: curr.file,
				line: curr.line,
				summary: `Domain ${curr.kind} "${curr.name}" documentation updated.`,
				requiresImplementationReview: true,
				...(prev.description !== undefined ? { before: prev.description } : {}),
				...(curr.description !== undefined ? { after: curr.description } : {}),
				format: "text",
				risk: "docs",
				...(usedBy ? { usedBy } : {}),
			});
		}
	}
	for (const [key, prev] of beforeDomain) {
		if (!afterDomain.has(key)) {
			record({
				category: "domain",
				kind: "removed",
				target: `domain:${prev.name}`,
				file: prev.file,
				line: prev.line,
				summary: `Removed domain ${prev.kind} "${prev.name}".`,
				requiresImplementationReview: true,
			});
		}
	}

	const beforeCases = new Set(
		before.behaviorTests.flatMap((t) =>
			t.cases.map((c) => `${t.file}::${c.name}`),
		),
	);
	const afterCases = new Set(
		after.behaviorTests.flatMap((t) =>
			t.cases.map((c) => `${t.file}::${c.name}`),
		),
	);
	for (const item of afterCases) {
		if (!beforeCases.has(item)) {
			const [file] = item.split("::");
			record({
				category: "behavior_test",
				kind: "added",
				target: item,
				...(file ? { file } : {}),
				summary: `Added behavioral test case "${item.split("::")[1] ?? item}".`,
				requiresImplementationReview: true,
			});
		}
	}
	for (const item of beforeCases) {
		if (!afterCases.has(item)) {
			const [file] = item.split("::");
			record({
				category: "behavior_test",
				kind: "removed",
				target: item,
				...(file ? { file } : {}),
				summary: `Removed behavioral test case "${item.split("::")[1] ?? item}".`,
				requiresImplementationReview: false,
			});
		}
	}

	// Layer 4: repositories, readers, and database migrations
	const infraKey = (item: ModelInfraItem) => `${item.kind}:${item.name}`;
	const beforeInfra = new Map(
		(before.infrastructure ?? []).map((item) => [infraKey(item), item]),
	);
	const afterInfra = new Map(
		(after.infrastructure ?? []).map((item) => [infraKey(item), item]),
	);
	for (const [key, curr] of afterInfra) {
		const prev = beforeInfra.get(key);
		const usedBy =
			curr.kind === "repository"
				? sortedRefs(endpointsByRepo, curr.name)
				: curr.kind === "reader"
					? sortedRefs(endpointsByReader, curr.name)
					: undefined;
		const methodUsedBy = (mName: string): readonly string[] | undefined => {
			if (curr.kind === "repository") {
				return (
					sortedRefs(endpointsByRepoMethod, `${curr.name}.${mName}`) ?? usedBy
				);
			}
			return usedBy;
		};
		if (!prev) {
			const addedDbSql =
				curr.kind === "database" &&
				curr.migrationSources &&
				curr.migrationSources.length > 0
					? curr.migrationSources
							.map((m) => `-- ${m.name}\n${m.sql}`)
							.join("\n\n")
					: undefined;
			const addedSource =
				addedDbSql ??
				curr.bodySource ??
				(curr.methods && curr.methods.length > 0
					? curr.methods.map((m) => m.source).join("\n\n")
					: undefined);
			record({
				category: "infrastructure",
				kind: "added",
				target: key,
				...(addedDbSql ? { field: "migrations" } : {}),
				file: curr.file,
				summary:
					curr.kind === "database" && curr.migrations?.length
						? `Added database "${curr.name}" (${curr.migrations.join(", ")}).`
						: `Added ${curr.kind} "${curr.name}".`,
				requiresImplementationReview: false,
				...(addedSource ? { after: addedSource, format: "code" as const } : {}),
				...(usedBy ? { usedBy } : {}),
			});
			continue;
		}
		// Prefer per-method diffs when methods are extracted so reviewers see exact SQL/query changes!
		let recordedMethodDiff = false;
		if (
			(prev.methods && prev.methods.length > 0) ||
			(curr.methods && curr.methods.length > 0)
		) {
			const prevMethods = new Map((prev.methods ?? []).map((m) => [m.name, m]));
			const currMethods = new Map((curr.methods ?? []).map((m) => [m.name, m]));
			for (const [mName, mCurr] of currMethods) {
				const mPrev = prevMethods.get(mName);
				const mRefs = methodUsedBy(mName);
				if (!mPrev) {
					recordedMethodDiff = true;
					record({
						category: "infrastructure",
						kind: "added",
						target: key,
						field: `method:${mName}`,
						file: curr.file,
						...(mCurr.line !== undefined ? { line: mCurr.line } : {}),
						summary: `Added ${curr.kind} method "${curr.name}.${mName}".`,
						requiresImplementationReview: false,
						after: mCurr.source,
						format: "code",
						...(mRefs ? { usedBy: mRefs } : {}),
					});
				} else if (mPrev.source !== mCurr.source) {
					recordedMethodDiff = true;
					record({
						category: "infrastructure",
						kind: "changed",
						target: key,
						field: `method:${mName}`,
						file: curr.file,
						...(mCurr.line !== undefined ? { line: mCurr.line } : {}),
						summary: `Updated ${curr.kind} method "${curr.name}.${mName}".`,
						requiresImplementationReview: false,
						before: mPrev.source,
						after: mCurr.source,
						format: "code",
						...(mRefs ? { usedBy: mRefs } : {}),
					});
				}
			}
			for (const [mName, mPrev] of prevMethods) {
				if (!currMethods.has(mName)) {
					recordedMethodDiff = true;
					const mRefs = methodUsedBy(mName);
					record({
						category: "infrastructure",
						kind: "removed",
						target: key,
						field: `method:${mName}`,
						file: curr.file,
						...(mPrev.line !== undefined ? { line: mPrev.line } : {}),
						summary: `Removed ${curr.kind} method "${curr.name}.${mName}".`,
						requiresImplementationReview: false,
						before: mPrev.source,
						format: "code",
						...(mRefs ? { usedBy: mRefs } : {}),
					});
				}
			}
		}
		// Check whether non-method code (helpers, table mapping, entity mappers) also changed
		// so editing a helper alongside a method is never silently dropped.
		const stripMethods = (
			source: string | undefined,
			methods: readonly ModelInfraMethod[] | undefined,
		): string | undefined => {
			if (!source) return undefined;
			let remainder = normalizeWhitespace(source);
			for (const m of methods ?? []) {
				const norm = normalizeWhitespace(m.source);
				if (norm) remainder = remainder.replace(norm, "");
			}
			return remainder;
		};
		const prevOutside = stripMethods(prev.bodySource, prev.methods);
		const currOutside = stripMethods(curr.bodySource, curr.methods);
		const outsideChanged =
			prevOutside !== undefined &&
			currOutside !== undefined &&
			prevOutside !== currOutside;
		const bodyChanged =
			(prev.bodyHash !== undefined &&
				curr.bodyHash !== undefined &&
				prev.bodyHash !== curr.bodyHash) ||
			(prev.bodySource !== undefined &&
				curr.bodySource !== undefined &&
				prev.bodySource !== curr.bodySource);
		if (
			(!recordedMethodDiff && bodyChanged) ||
			(recordedMethodDiff && outsideChanged)
		) {
			record({
				category: "infrastructure",
				kind: "changed",
				target: key,
				field: recordedMethodDiff ? "helpers" : "bodyHash",
				file: curr.file,
				summary: recordedMethodDiff
					? `${curr.kind[0]?.toUpperCase()}${curr.kind.slice(1)} "${curr.name}" helper/configuration code also updated.`
					: `${curr.kind[0]?.toUpperCase()}${curr.kind.slice(1)} "${curr.name}" implementation updated.`,
				requiresImplementationReview: false,
				...(prev.bodySource !== undefined ? { before: prev.bodySource } : {}),
				...(curr.bodySource !== undefined ? { after: curr.bodySource } : {}),
				format: "code",
				...(usedBy ? { usedBy } : {}),
			});
		}
		if (
			curr.kind === "database" &&
			JSON.stringify(prev.migrations ?? []) !==
				JSON.stringify(curr.migrations ?? [])
		) {
			const prevSet = new Set(prev.migrations ?? []);
			const addedMigs = (curr.migrations ?? []).filter((m) => !prevSet.has(m));
			const addedSql = (curr.migrationSources ?? [])
				.filter((m) => addedMigs.includes(m.name))
				.map((m) => `-- ${m.name}\n${m.sql}`)
				.join("\n\n");
			record({
				category: "infrastructure",
				kind: "changed",
				target: key,
				field: "migrations",
				file: curr.file,
				summary:
					addedMigs.length > 0
						? `Added ${addedMigs.length} migration${addedMigs.length === 1 ? "" : "s"} to "${curr.name}": ${addedMigs.join(", ")}.`
						: `Database "${curr.name}" migrations changed.`,
				requiresImplementationReview: false,
				...(addedSql
					? { after: addedSql, format: "code" as const }
					: {
							before: (prev.migrations ?? []).join("\n"),
							after: (curr.migrations ?? []).join("\n"),
							format: "list" as const,
						}),
			});
		}
	}
	for (const [key, prev] of beforeInfra) {
		if (!afterInfra.has(key)) {
			record({
				category: "infrastructure",
				kind: "removed",
				target: key,
				file: prev.file,
				summary: `Removed ${prev.kind} "${prev.name}".`,
				requiresImplementationReview: false,
			});
		}
	}

	const prevBoundaryKeys = new Set(
		(before.contractBoundaries ?? []).map(
			(w) => `${w.address}:${w.typeName}:${w.definedIn}`,
		),
	);
	const introducedContractBoundaries = (after.contractBoundaries ?? []).filter(
		(w) => !prevBoundaryKeys.has(`${w.address}:${w.typeName}:${w.definedIn}`),
	);

	const layers = {
		domain: changes.filter((c) => c.layer === "domain").length,
		application: changes.filter((c) => c.layer === "application").length,
		boundaries: changes.filter((c) => c.layer === "boundaries").length,
		infrastructure: changes.filter((c) => c.layer === "infrastructure").length,
	};

	return {
		...(fromRef ? { fromRef } : {}),
		layers,
		changes,
		implementationQueue: [...queue].sort(),
		...(introducedContractBoundaries.length > 0
			? { introducedContractBoundaries }
			: {}),
	};
}

/** Render a concise, agent-friendly Markdown overview of the application domain model. */
export function renderModelMarkdown(
	model: ApplicationModel,
	options: { readonly includeHttp?: boolean } = {},
): string {
	const includeHttp = options.includeHttp ?? true;
	const lines: string[] = [`# Domain Model: ${model.application}`, ""];

	lines.push("## Modules");
	for (const mod of model.modules) {
		const tags: string[] = [];
		if (mod.dependsOn.length > 0)
			tags.push(
				`depends on: ${mod.dependsOn.map((d) => `\`${d}\``).join(", ")}`,
			);
		if (mod.observedDependencies.length > 0)
			tags.push(
				`observed calls: ${mod.observedDependencies.map((d) => `\`${d}\``).join(", ")}`,
			);
		if (mod.ports.length > 0)
			tags.push(`ports: ${mod.ports.map((p) => `\`${p.name}\``).join(", ")}`);
		lines.push(
			`- \`${mod.name}\` (${mod.endpoints.length} use case(s)${tags.length ? `; ${tags.join("; ")}` : ""})${mod.description ? ` — ${mod.description}` : ""}`,
		);
	}
	lines.push("");

	for (const mod of model.modules) {
		lines.push(`## Module: ${mod.name}`);
		if (mod.description) lines.push("", mod.description);
		lines.push("", "### Use Cases");
		for (const ep of mod.endpoints) {
			const badges: string[] = [];
			if (includeHttp && ep.http)
				badges.push(`\`${ep.http.method} ${ep.http.path}\``);
			else if (includeHttp && ep.httpPending) badges.push("`http: pending`");
			if (ep.background) {
				const bgParts = [
					ep.background.mode ? `mode=${ep.background.mode}` : undefined,
					ep.background.maxAttempts
						? `maxAttempts=${ep.background.maxAttempts}`
						: undefined,
				].filter(Boolean);
				badges.push(`\`background(${bgParts.join(", ") || "enabled"})\``);
			}
			if (ep.idempotency) {
				badges.push(
					`\`idempotent(key=${ep.idempotency.key}, op=${ep.idempotency.operation})\``,
				);
			}
			badges.push(`[${ep.implementation}]`);
			lines.push(`- **${ep.mode} \`${ep.address}\`** ${badges.join(" ")}`);
			if (ep.description) lines.push(`  ${ep.description}`);
			if (ep.inputType) {
				lines.push(
					`  - Input: \`${ep.inputType}\`${ep.inputSchemaSource ? " (refined)" : ""}`,
				);
			}
			if (ep.inputSchemaSource) {
				lines.push(`  - Schema: \`${ep.inputSchemaSource}\``);
			}
			if (ep.outputType) lines.push(`  - Output: \`${ep.outputType}\``);
			if (ep.errors.length > 0) {
				const errText = ep.errors
					.map((e) =>
						includeHttp && e.status !== undefined
							? `\`${e.kind}\` (${e.status})`
							: `\`${e.kind}\``,
					)
					.join(", ");
				lines.push(`  - Errors: ${errText}`);
			}
			if (ep.observedFlows) {
				const flowParts: string[] = [];
				if (ep.observedFlows.calls.length > 0)
					flowParts.push(`calls=[${ep.observedFlows.calls.join(", ")}]`);
				if (ep.observedFlows.enqueues.length > 0)
					flowParts.push(`enqueues=[${ep.observedFlows.enqueues.join(", ")}]`);
				if (ep.observedFlows.ports.length > 0)
					flowParts.push(`ports=[${ep.observedFlows.ports.join(", ")}]`);
				for (const uow of ep.observedFlows.unitOfWork) {
					const inner: string[] = [];
					if (uow.repositories.length > 0)
						inner.push(`repos=[${uow.repositories.join(", ")}]`);
					if (uow.enqueues.length > 0)
						inner.push(`enqueues=[${uow.enqueues.join(", ")}]`);
					flowParts.push(`unitOfWork(${uow.database}: ${inner.join(", ")})`);
				}
				if (flowParts.length > 0)
					lines.push(`  - Observed flows: ${flowParts.join("; ")}`);
			}
		}

		if (mod.ports.length > 0) {
			lines.push("", "### Ports");
			for (const port of mod.ports) {
				lines.push(
					`- **\`${port.name}\`** (\`${port.interfaceType}\`) [${port.implementation}]${port.description ? ` — ${port.description}` : ""}`,
				);
				for (const method of port.methods) {
					lines.push(
						`  - \`${method.signature}\`${method.description ? ` — ${method.description}` : ""}`,
					);
				}
			}
		}
		lines.push("");
	}

	if (model.domain.length > 0) {
		lines.push("## Domain Vocabulary");
		const byFile = new Map<string, ModelDomainSymbol[]>();
		for (const sym of model.domain) {
			const list = byFile.get(sym.file) ?? [];
			list.push(sym);
			byFile.set(sym.file, list);
		}
		for (const [file, syms] of byFile) {
			lines.push("", `### ${file}`);
			for (const sym of syms) {
				const hashTag = sym.bodyHash ? ` *(rule \`${sym.bodyHash}\`)*` : "";
				const docTag = sym.description ? ` — ${sym.description}` : "";
				lines.push(`- \`${sym.definition}\`${hashTag}${docTag}`);
			}
		}
		lines.push("");
	}

	if (model.behaviorTests.length > 0) {
		lines.push("## Behavioral Specs");
		for (const spec of model.behaviorTests) {
			lines.push(`- \`${spec.file}\``);
			for (const c of spec.cases) {
				const targets =
					c.endpoints.length > 0
						? ` -> ${c.endpoints.map((e) => `\`${e}\``).join(", ")}`
						: "";
				lines.push(`  - "${c.name}"${targets}`);
			}
		}
		lines.push("");
	}

	if (model.compatibility.length > 0) {
		lines.push("## Catalog Compatibility Warnings");
		for (const warning of model.compatibility) {
			lines.push(
				`- [${warning.severity}] \`${warning.address}\`: ${warning.message}`,
			);
		}
		lines.push("");
	}

	return `${lines.join("\n").trimEnd()}\n`;
}

/** Render a concise Markdown diff of domain-model changes and the implementation review queue. */
export function renderModelDiffMarkdown(diff: ModelDiff): string {
	const header = diff.fromRef
		? `# Domain Model Diff (vs ${diff.fromRef})`
		: "# Domain Model Diff";
	if (diff.changes.length === 0) {
		return `${header}\n\nNo domain model changes.\n`;
	}
	const lines: string[] = [header, "", "## Changes"];
	for (const change of diff.changes) {
		const prefix =
			change.kind === "added" ? "+" : change.kind === "removed" ? "-" : "~";
		lines.push(
			`- ${prefix} [${change.category}] **\`${change.target}\`**: ${change.summary}`,
		);
	}
	if (diff.implementationQueue.length > 0) {
		lines.push("", "## Implementation Review Queue");
		for (const item of diff.implementationQueue) {
			lines.push(`- \`${item}\``);
		}
	}
	return `${lines.join("\n")}\n`;
}
