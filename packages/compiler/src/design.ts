import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { canonicalJson } from "telos/internal/wire";
import ts from "typescript";
import {
	type ContractBoundaryWarning,
	checkContractBoundaries,
} from "./boundaries.ts";
import { initialApplicationProgram, loadCompilerOptions } from "./compile.ts";
import { compileComposition } from "./composition.ts";
import { compileEndpoint } from "./contracts.ts";
import { walkValueDependencies } from "./dependencies.ts";
import {
	CompilationError,
	type CompilerDiagnostic,
	Diagnostics,
} from "./diagnostics.ts";
import { discoverFiles } from "./discover.ts";
import type {
	ApplicationManifest,
	DatabaseManifest,
	NamedDeclaration,
} from "./model.ts";
import {
	applicationSources,
	createApplicationProgram,
	type SourceCache,
} from "./program.ts";
import {
	renderBrowser,
	renderDesignClients,
	renderHttp,
	renderServer,
} from "./render.ts";
import { factoryOf } from "./symbols.ts";

export type DeclarationState = "defined" | "unimplemented" | "contract_unknown";
export type ImplementationState =
	| "ok"
	| "unimplemented"
	| "drifted"
	| "uncheckable";

export type EndpointWorkItem = {
	readonly address: string;
	readonly module: string;
	readonly name: string;
	readonly file: string;
	readonly declaration: DeclarationState;
	readonly implementation: ImplementationState;
	readonly httpPending?: true;
	readonly diagnostics: readonly CompilerDiagnostic[];
};

export type PortWorkItem = {
	readonly name: string;
	readonly module?: string;
	readonly file: string;
	readonly declaration: "defined" | "unimplemented";
	readonly implementation: ImplementationState;
	readonly diagnostics: readonly CompilerDiagnostic[];
};

export type CompatibilityWarning = {
	readonly kind:
		| "removed_background_operation"
		| "disabled_background_operation"
		| "removed_exposed_endpoint"
		| "removed_endpoint"
		| "changed_http_route"
		| "changed_operation_mode"
		| "required_background_execution"
		| "changed_job_request"
		| "changed_idempotency"
		| "changed_wire_contract";
	readonly severity: "breaking" | "warning" | "info";
	readonly address: string;
	readonly movedTo?: string;
	readonly message: string;
};

export type WebConsumerStatus = {
	readonly name: string;
	readonly directory: string;
	readonly status: "ok" | "drifted" | "uncheckable";
	readonly diagnostics: readonly CompilerDiagnostic[];
};

export type DesignCompileResult = {
	readonly manifest: ApplicationManifest;
	readonly behaviorTests: readonly string[];
	readonly endpoints: readonly EndpointWorkItem[];
	readonly ports: readonly PortWorkItem[];
	readonly compatibility: readonly CompatibilityWarning[];
	readonly contractBoundaries: readonly ContractBoundaryWarning[];
	readonly webConsumers: readonly WebConsumerStatus[];
	readonly generated: Readonly<Record<string, string>>;
};

export type CompileDesignOptions = {
	readonly baselineManifest?: ApplicationManifest;
	/** Typecheck declared web apps against the projected `~telos/browser` surface. */
	readonly checkWeb?: boolean;
};

type Replacement = {
	readonly start: number;
	readonly end: number;
	readonly text: string;
};

function preserveNewlines(source: string, start: number, end: number): string {
	let count = 0;
	for (let index = start; index < end; index++) {
		if (source.charCodeAt(index) === 10) count++;
	}
	return "\n".repeat(count);
}

function applyReplacements(
	source: string,
	replacements: readonly Replacement[],
): string {
	if (replacements.length === 0) return source;
	const sorted = [...replacements].sort(
		(left, right) => right.start - left.start,
	);
	let out = source;
	for (const edit of sorted) {
		const newlines = preserveNewlines(source, edit.start, edit.end);
		out = out.slice(0, edit.start) + edit.text + newlines + out.slice(edit.end);
	}
	return out;
}

function importBindingNames(
	source: ts.SourceFile,
	moduleName: string,
	exportedName: string,
): Set<string> {
	const names = new Set<string>();
	for (const statement of source.statements) {
		if (
			!ts.isImportDeclaration(statement) ||
			!ts.isStringLiteral(statement.moduleSpecifier) ||
			statement.moduleSpecifier.text !== moduleName
		)
			continue;
		const bindings = statement.importClause?.namedBindings;
		if (!bindings || !ts.isNamedImports(bindings)) continue;
		for (const element of bindings.elements) {
			const original = element.propertyName?.text ?? element.name.text;
			if (original === exportedName) names.add(element.name.text);
		}
	}
	return names;
}

function unwrapSyntax(node: ts.Expression): ts.Expression {
	let current = node;
	while (
		ts.isParenthesizedExpression(current) ||
		ts.isAsExpression(current) ||
		ts.isSatisfiesExpression(current)
	)
		current = current.expression;
	return current;
}

function resolveLocalConstObject(
	source: ts.SourceFile,
	expr: ts.Expression,
	seen = new Set<string>(),
): ts.ObjectLiteralExpression | undefined {
	const inner = unwrapSyntax(expr);
	if (ts.isObjectLiteralExpression(inner)) return inner;
	if (!ts.isIdentifier(inner) || seen.has(inner.text)) return undefined;
	seen.add(inner.text);
	for (const statement of source.statements) {
		if (!ts.isVariableStatement(statement)) continue;
		for (const decl of statement.declarationList.declarations) {
			if (
				ts.isIdentifier(decl.name) &&
				decl.name.text === inner.text &&
				decl.initializer
			) {
				return resolveLocalConstObject(source, decl.initializer, seen);
			}
		}
	}
	return undefined;
}

function objectLiteralHasKey(
	source: ts.SourceFile,
	obj: ts.ObjectLiteralExpression,
	key: string,
	seen = new Set<ts.Node>(),
): boolean {
	if (seen.has(obj)) return false;
	seen.add(obj);
	for (const prop of obj.properties) {
		if (
			(ts.isPropertyAssignment(prop) ||
				ts.isShorthandPropertyAssignment(prop)) &&
			(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
			prop.name.text === key
		) {
			return true;
		}
		if (ts.isSpreadAssignment(prop)) {
			const spreadObj = resolveLocalConstObject(source, prop.expression);
			if (spreadObj && objectLiteralHasKey(source, spreadObj, key, seen))
				return true;
		}
	}
	return false;
}

function isCallToAny(node: ts.Expression, names: ReadonlySet<string>): boolean {
	const inner = unwrapSyntax(node);
	return (
		ts.isCallExpression(inner) &&
		ts.isIdentifier(inner.expression) &&
		names.has(inner.expression.text)
	);
}

function collectReferencedIdentifiers(source: ts.SourceFile): Set<string> {
	const used = new Set<string>();
	const visit = (node: ts.Node): void => {
		if (ts.isImportDeclaration(node)) return;
		if (ts.isIdentifier(node)) {
			// Skip property names in `{ foo: value }` and `obj.foo`, but keep shorthand `{ foo }` and computed `[foo]`.
			const parent = node.parent;
			if (
				(ts.isPropertyAccessExpression(parent) && parent.name === node) ||
				(ts.isPropertyAssignment(parent) && parent.name === node) ||
				(ts.isPropertySignature(parent) && parent.name === node) ||
				(ts.isMethodSignature(parent) && parent.name === node) ||
				(ts.isMethodDeclaration(parent) && parent.name === node) ||
				(ts.isParameter(parent) && parent.name === node) ||
				(ts.isBindingElement(parent) && parent.propertyName === node)
			) {
				return;
			}
			used.add(node.text);
			return;
		}
		ts.forEachChild(node, visit);
	};
	for (const statement of source.statements) visit(statement);
	return used;
}

function pruneUnusedImports(fileName: string, content: string): string {
	const source = ts.createSourceFile(
		fileName,
		content,
		ts.ScriptTarget.Latest,
		true,
	);
	const used = collectReferencedIdentifiers(source);
	const edits: Replacement[] = [];
	for (const statement of source.statements) {
		if (!ts.isImportDeclaration(statement)) continue;
		const clause = statement.importClause;
		if (!clause) continue; // keep side-effect imports
		const defaultUsed = clause.name ? used.has(clause.name.text) : false;
		const bindings = clause.namedBindings;
		if (bindings && ts.isNamespaceImport(bindings)) {
			if (!defaultUsed && !used.has(bindings.name.text)) {
				edits.push({
					start: statement.getStart(source),
					end: statement.getEnd(),
					text: "",
				});
			}
			continue;
		}
		if (bindings && ts.isNamedImports(bindings)) {
			const kept = bindings.elements.filter((el) => used.has(el.name.text));
			if (!defaultUsed && kept.length === 0) {
				edits.push({
					start: statement.getStart(source),
					end: statement.getEnd(),
					text: "",
				});
			} else if (
				kept.length !== bindings.elements.length ||
				(clause.name && !defaultUsed)
			) {
				const typeOnly = clause.isTypeOnly ? "type " : "";
				const parts: string[] = [];
				if (clause.name && defaultUsed) parts.push(clause.name.text);
				if (kept.length > 0) {
					parts.push(`{ ${kept.map((el) => el.getText(source)).join(", ")} }`);
				}
				edits.push({
					start: statement.getStart(source),
					end: statement.getEnd(),
					text: `import ${typeOnly}${parts.join(", ")} from ${statement.moduleSpecifier.getText(source)};`,
				});
			}
			continue;
		}
		if (clause.name && !defaultUsed) {
			edits.push({
				start: statement.getStart(source),
				end: statement.getEnd(),
				text: "",
			});
		}
	}
	return applyReplacements(content, edits);
}

const MODULE_IMPL_FIELDS = new Set([
	"databases",
	"repositories",
	"readers",
	"secrets",
	"buckets",
	"caches",
	"rateLimits",
	"locks",
]);

const DESIGN_HANDLER_STUB =
	'(() => Promise.reject(new Error("design-elided")) as Promise<never>)';
const DESIGN_PORT_STUB =
	'({ default: () => Promise.reject(new Error("design-elided")) as Promise<never> })';

/**
 * Produce a virtual design-slice projection of one source file:
 * - Elides implementation-only resource fields on `defineModule`.
 * - Elides handler arg 1 on operation declarations whose arg 0 carries a self-sufficient contract (`output` + `input`, or `output` + zero-arg handler, or a raw HTTP handler).
 * - Elides adapter bodies on `port()` calls while preserving `<T>`, `name`, and `unimplemented()` markers.
 * - Prunes imports that were only used by the elided spans, preserving line numbers.
 */
export function projectDesignFile(
	fileName: string,
	content: string,
	elideAllHandlers = false,
): { readonly content: string; readonly modified: boolean } {
	const source = ts.createSourceFile(
		fileName,
		content,
		ts.ScriptTarget.Latest,
		true,
	);
	const defineModuleNames = importBindingNames(
		source,
		"telos/module",
		"defineModule",
	);
	const rawNames = importBindingNames(source, "telos/api", "rawHttp");
	const apiNames = new Set([
		...rawNames,
		...importBindingNames(source, "telos/api", "query"),
		...importBindingNames(source, "telos/api", "command"),
	]);
	const unimplementedNames = importBindingNames(
		source,
		"telos/api",
		"unimplemented",
	);
	const portNames = importBindingNames(source, "telos/port", "port");

	if (
		defineModuleNames.size === 0 &&
		apiNames.size === 0 &&
		portNames.size === 0
	) {
		return { content, modified: false };
	}

	const edits: Replacement[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
			const callee = node.expression.text;
			if (defineModuleNames.has(callee) && node.arguments[0]) {
				const obj = resolveLocalConstObject(source, node.arguments[0]);
				if (obj) {
					for (const prop of obj.properties) {
						if (
							(ts.isPropertyAssignment(prop) ||
								ts.isShorthandPropertyAssignment(prop)) &&
							(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
							MODULE_IMPL_FIELDS.has(prop.name.text)
						) {
							let end = prop.getEnd();
							while (end < content.length && content[end] === " ") end++;
							if (content[end] === ",") end++;
							edits.push({ start: prop.getStart(source), end, text: "" });
						}
					}
				}
			} else if (apiNames.has(callee) && node.arguments[0]) {
				const arg0 = node.arguments[0];
				const arg1 = node.arguments[1] ?? arg0;
				if (!isCallToAny(arg1, unimplementedNames)) {
					const obj =
						node.arguments.length === 2
							? resolveLocalConstObject(source, arg0)
							: undefined;
					const isRaw = rawNames.has(callee);
					const hasOutput = obj
						? objectLiteralHasKey(source, obj, "output")
						: false;
					const hasInput = obj
						? objectLiteralHasKey(source, obj, "input")
						: false;
					const innerHandler = unwrapSyntax(arg1);
					const isZeroArgInline =
						(ts.isArrowFunction(innerHandler) ||
							ts.isFunctionExpression(innerHandler)) &&
						innerHandler.parameters.length === 0;
					if (
						elideAllHandlers ||
						isRaw ||
						(hasOutput && (hasInput || isZeroArgInline))
					) {
						edits.push({
							start: arg1.getStart(source),
							end: arg1.getEnd(),
							text: DESIGN_HANDLER_STUB,
						});
					}
				}
			} else if (
				portNames.has(callee) &&
				node.arguments[0] &&
				node.arguments[1]
			) {
				const arg1 = node.arguments[1];
				if (!isCallToAny(arg1, unimplementedNames)) {
					const obj = resolveLocalConstObject(source, arg1);
					let defaultIsUnimplemented = false;
					if (obj) {
						for (const prop of obj.properties) {
							if (
								ts.isPropertyAssignment(prop) &&
								(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
								prop.name.text === "default" &&
								isCallToAny(prop.initializer, unimplementedNames)
							) {
								defaultIsUnimplemented = true;
							}
						}
					}
					if (!defaultIsUnimplemented) {
						edits.push({
							start: arg1.getStart(source),
							end: arg1.getEnd(),
							text: DESIGN_PORT_STUB,
						});
					} else {
						const unimplName = [...unimplementedNames][0] ?? "unimplemented";
						edits.push({
							start: arg1.getStart(source),
							end: arg1.getEnd(),
							text: `{ default: ${unimplName}() }`,
						});
					}
				}
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(source);

	if (edits.length === 0) return { content, modified: false };
	const rewritten = applyReplacements(content, edits);
	const pruned = pruneUnusedImports(fileName, rewritten);
	return { content: pruned, modified: pruned !== content };
}

function collectModuleSpecifiers(source: ts.SourceFile): string[] {
	const specifiers: string[] = [];
	const visit = (node: ts.Node): void => {
		if (
			(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
			node.moduleSpecifier &&
			ts.isStringLiteral(node.moduleSpecifier)
		) {
			specifiers.push(node.moduleSpecifier.text);
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return specifiers;
}

/** Discover opt-in `*.behavior.test.ts` specifications under the application root. */
export function discoverBehaviorTests(root: string): string[] {
	const found: string[] = [];
	const walk = (directory: string): void => {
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
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile() && entry.name.endsWith(".behavior.test.ts"))
				found.push(full);
		}
	};
	walk(root);
	return found.sort();
}

export function projectDesignSources(
	root: string,
	roots: readonly string[],
	options: ts.CompilerOptions,
	elideAllHandlers = false,
): { readonly projected: Record<string, string>; readonly files: Set<string> } {
	const projected: Record<string, string> = {};
	const visited = new Set<string>();
	const queue = [...roots.map((file) => resolve(file))];
	const normalizedRoot = resolve(root);

	while (queue.length > 0) {
		const file = queue.pop();
		if (!file || visited.has(file)) continue;
		visited.add(file);
		if (
			!file.startsWith(`${normalizedRoot}${sep}`) ||
			file.includes(`${sep}node_modules${sep}`) ||
			file.includes(`${sep}.telos${sep}`) ||
			!existsSync(file)
		)
			continue;
		const original = readFileSync(file, "utf8");
		const result = projectDesignFile(file, original, elideAllHandlers);
		if (result.modified) projected[file] = result.content;
		const parsed = ts.createSourceFile(
			file,
			result.content,
			ts.ScriptTarget.Latest,
			true,
		);
		for (const specifier of collectModuleSpecifiers(parsed)) {
			if (specifier.startsWith("~telos/")) continue;
			const resolved = ts.resolveModuleName(
				specifier,
				file,
				options,
				ts.sys,
			).resolvedModule;
			if (resolved && !resolved.isExternalLibraryImport) {
				queue.push(resolve(resolved.resolvedFileName));
			}
		}
	}
	return { projected, files: visited };
}

function implementationArgSpans(
	program: ts.Program,
	source: ts.SourceFile,
): readonly { readonly start: number; readonly end: number }[] {
	const spans: { start: number; end: number }[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isCallExpression(node)) {
			const factory = factoryOf(program, node);
			const handler =
				factory === "api"
					? node.arguments.at(-1)
					: factory === "port"
						? node.arguments[1]
						: undefined;
			if (handler) {
				spans.push({
					start: handler.getStart(source),
					end: handler.getEnd(),
				});
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return spans;
}

function convertTsDiagnostics(
	root: string,
	items: readonly ts.Diagnostic[],
): CompilerDiagnostic[] {
	const out: CompilerDiagnostic[] = [];
	for (const diagnostic of items) {
		if (diagnostic.category !== ts.DiagnosticCategory.Error) continue;
		const source = diagnostic.file;
		const position =
			source && diagnostic.start !== undefined
				? source.getLineAndCharacterOfPosition(diagnostic.start)
				: undefined;
		out.push({
			code: `TS${diagnostic.code}`,
			message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
			...(source
				? { file: relative(root, source.fileName).split("\\").join("/") }
				: {}),
			...(position
				? { line: position.line + 1, column: position.character + 1 }
				: {}),
		});
	}
	return out;
}

export function findExportedCall(
	program: ts.Program,
	file: string,
	exportName: string,
	factory: "api" | "port",
): ts.CallExpression | undefined {
	const source = program.getSourceFile(file);
	if (!source) return undefined;
	const checker = program.getTypeChecker();
	const moduleSymbol = checker.getSymbolAtLocation(source);
	const exported = moduleSymbol
		? checker
				.getExportsOfModule(moduleSymbol)
				.find((entry) => entry.name === exportName)
		: undefined;
	if (!exported) return undefined;
	const target =
		exported.flags & ts.SymbolFlags.Alias
			? checker.getAliasedSymbol(exported)
			: exported;
	const decl = target.valueDeclaration ?? target.declarations?.[0];
	let expr: ts.Expression | undefined;
	if (decl && ts.isVariableDeclaration(decl)) expr = decl.initializer;
	else if (decl && ts.isExportAssignment(decl)) expr = decl.expression;
	if (!expr) return undefined;
	const inner = unwrapSyntax(expr);
	return ts.isCallExpression(inner) && factoryOf(program, inner) === factory
		? inner
		: undefined;
}

function collectDynamicImportSpecifiers(rootNode: ts.Node): string[] {
	const out: string[] = [];
	const visit = (node: ts.Node): void => {
		if (
			ts.isCallExpression(node) &&
			node.expression.kind === ts.SyntaxKind.ImportKeyword &&
			node.arguments[0] &&
			ts.isStringLiteralLike(node.arguments[0])
		) {
			out.push(node.arguments[0].text);
		}
		ts.forEachChild(node, visit);
	};
	visit(rootNode);
	return out;
}

function inspectImplementation(
	root: string,
	realRoots: readonly string[],
	manifest: ApplicationManifest,
	options: ts.CompilerOptions,
	designGenerated: Record<string, string>,
	sourceCache: SourceCache,
): {
	readonly endpoints: readonly EndpointWorkItem[];
	readonly ports: readonly PortWorkItem[];
	readonly contractBoundaries: readonly ContractBoundaryWarning[];
	readonly realResources: {
		readonly databases: readonly DatabaseManifest[];
		readonly repositories: readonly NamedDeclaration[];
		readonly readers: readonly NamedDeclaration[];
		readonly secrets: readonly NamedDeclaration[];
		readonly buckets: readonly NamedDeclaration[];
		readonly caches: readonly NamedDeclaration[];
		readonly rateLimits: readonly NamedDeclaration[];
		readonly locks: readonly NamedDeclaration[];
	};
} {
	const appFile = discoverFiles(root).app;
	const program = createApplicationProgram(
		root,
		[...new Set(realRoots)],
		options,
		designGenerated,
		sourceCache,
	);
	const checker = program.getTypeChecker();

	const bootstrapDiag = new Diagnostics(root);
	const realBootstrap = bootstrapDiag.capture(
		"TELOS_COMPOSITION",
		program.getSourceFile(appFile),
		() =>
			compileComposition(program, root, appFile, bootstrapDiag, true, false),
	);
	const realResources = {
		databases: realBootstrap?.databases ?? [],
		repositories: realBootstrap?.repositories ?? [],
		readers: realBootstrap?.readers ?? [],
		secrets: realBootstrap?.secrets ?? [],
		buckets: realBootstrap?.buckets ?? [],
		caches: realBootstrap?.caches ?? [],
		rateLimits: realBootstrap?.rateLimits ?? [],
		locks: realBootstrap?.locks ?? [],
	};

	const endpoints: EndpointWorkItem[] = [];
	const realApiCalls = new Map<string, ts.CallExpression>();
	const realPortCalls = new Map<string, ts.CallExpression>();

	for (const api of manifest.apis) {
		const fullFile = resolve(root, api.file);
		const apiCall = findExportedCall(program, fullFile, api.exportName, "api");
		if (apiCall) realApiCalls.set(api.address, apiCall);
		if (api.unimplemented) {
			endpoints.push({
				address: api.address,
				module: api.module,
				name: api.name,
				file: api.file,
				declaration: "unimplemented",
				implementation: "unimplemented",
				...(api.httpPending ? { httpPending: true as const } : {}),
				diagnostics: [],
			});
			continue;
		}
		const declarationState: DeclarationState = api.contractUnknown
			? "contract_unknown"
			: "defined";
		const apiSource = program.getSourceFile(fullFile);
		const handlerNode = apiCall?.arguments.at(-1);
		if (!apiSource || !apiCall || !handlerNode) {
			endpoints.push({
				address: api.address,
				module: api.module,
				name: api.name,
				file: api.file,
				declaration: declarationState,
				implementation: "uncheckable",
				...(api.httpPending ? { httpPending: true as const } : {}),
				diagnostics: [
					{
						code: "TELOS_UNCHECKABLE",
						message: `Could not locate the implementation for ${api.address}.`,
						file: api.file,
					},
				],
			});
			continue;
		}

		// Collect all local files reachable from the handler's value closure.
		const closureFiles = new Set<ts.SourceFile>([apiSource]);
		walkValueDependencies(
			program,
			[{ node: handlerNode, label: api.address }],
			(node) => {
				if (
					ts.isCallExpression(node) &&
					factoryOf(program, node) === "api" &&
					node !== apiCall
				)
					return false;
				closureFiles.add(node.getSourceFile());
				return undefined;
			},
		);

		const uncheckableDiagnostics: CompilerDiagnostic[] = [];
		const driftedDiagnostics: CompilerDiagnostic[] = [];

		for (const file of closureFiles) {
			const syntax = convertTsDiagnostics(
				root,
				program.getSyntacticDiagnostics(file),
			);
			uncheckableDiagnostics.push(...syntax);
			const semantic = program.getSemanticDiagnostics(file);
			for (const diag of semantic) {
				if (diag.category !== ts.DiagnosticCategory.Error) continue;
				const converted = convertTsDiagnostics(root, [diag]);
				// Missing module imports (TS2307) make the closure uncheckable rather than merely drifted.
				if (diag.code === 2307) uncheckableDiagnostics.push(...converted);
				else driftedDiagnostics.push(...converted);
			}
		}

		if (uncheckableDiagnostics.length > 0) {
			endpoints.push({
				address: api.address,
				module: api.module,
				name: api.name,
				file: api.file,
				declaration: declarationState,
				implementation: "uncheckable",
				...(api.httpPending ? { httpPending: true as const } : {}),
				diagnostics: dedupeDiagnostics(uncheckableDiagnostics),
			});
			continue;
		}

		// Verify strict contract conformance (handler params, output assignability, two-way Outcome errors).
		try {
			compileEndpoint(
				checker,
				{
					module: api.module,
					name: api.name,
					initializer: apiCall,
					call: apiCall,
				},
				{ design: false, program },
			);
		} catch (error) {
			const pos = apiSource.getLineAndCharacterOfPosition(
				handlerNode.getStart(apiSource),
			);
			driftedDiagnostics.push({
				code: "TELOS_CONTRACT",
				message: error instanceof Error ? error.message : String(error),
				file: api.file,
				line: pos.line + 1,
				column: pos.character + 1,
			});
		}

		endpoints.push({
			address: api.address,
			module: api.module,
			name: api.name,
			file: api.file,
			declaration: declarationState,
			implementation:
				declarationState === "contract_unknown"
					? "uncheckable"
					: driftedDiagnostics.length > 0
						? "drifted"
						: "ok",
			...(api.httpPending ? { httpPending: true as const } : {}),
			diagnostics: dedupeDiagnostics(driftedDiagnostics),
		});
	}

	const ports: PortWorkItem[] = [];
	for (const port of manifest.ports) {
		const fullFile = resolve(root, port.file);
		const portCall = findExportedCall(
			program,
			fullFile,
			port.exportName,
			"port",
		);
		if (portCall) realPortCalls.set(port.name, portCall);
		if (port.unimplemented) {
			ports.push({
				name: port.name,
				...(port.module ? { module: port.module } : {}),
				file: port.file,
				declaration: "unimplemented",
				implementation: "unimplemented",
				diagnostics: [],
			});
			continue;
		}
		const portSource = program.getSourceFile(fullFile);
		const adaptersNode = portCall?.arguments[1];
		if (!portSource || !portCall || !adaptersNode) {
			ports.push({
				name: port.name,
				...(port.module ? { module: port.module } : {}),
				file: port.file,
				declaration: "defined",
				implementation: "uncheckable",
				diagnostics: [
					{
						code: "TELOS_UNCHECKABLE",
						message: `Could not locate port() declaration for ${port.name}.`,
						file: port.file,
					},
				],
			});
			continue;
		}

		const closureFiles = new Set<ts.SourceFile>([portSource]);
		const missingImports: CompilerDiagnostic[] = [];
		walkValueDependencies(
			program,
			[{ node: adaptersNode, label: `port ${port.name}` }],
			(node) => {
				closureFiles.add(node.getSourceFile());
				return undefined;
			},
		);
		for (const specifier of collectDynamicImportSpecifiers(adaptersNode)) {
			const resolved = ts.resolveModuleName(
				specifier,
				fullFile,
				options,
				ts.sys,
			).resolvedModule;
			const target = resolved
				? program.getSourceFile(resolved.resolvedFileName)
				: undefined;
			if (!target) {
				missingImports.push({
					code: "TS2307",
					message: `Cannot find adapter module "${specifier}" referenced by port ${port.name}.`,
					file: port.file,
				});
			} else {
				closureFiles.add(target);
			}
		}

		const uncheckable: CompilerDiagnostic[] = [...missingImports];
		const drifted: CompilerDiagnostic[] = [];
		for (const file of closureFiles) {
			uncheckable.push(
				...convertTsDiagnostics(root, program.getSyntacticDiagnostics(file)),
			);
			for (const diag of program.getSemanticDiagnostics(file)) {
				if (diag.category !== ts.DiagnosticCategory.Error) continue;
				const converted = convertTsDiagnostics(root, [diag]);
				if (diag.code === 2307) uncheckable.push(...converted);
				else drifted.push(...converted);
			}
		}

		ports.push({
			name: port.name,
			...(port.module ? { module: port.module } : {}),
			file: port.file,
			declaration: "defined",
			implementation:
				uncheckable.length > 0
					? "uncheckable"
					: drifted.length > 0
						? "drifted"
						: "ok",
			diagnostics: dedupeDiagnostics(
				uncheckable.length > 0 ? uncheckable : drifted,
			),
		});
	}

	const enrichedManifest: ApplicationManifest = {
		...manifest,
		databases: realResources.databases,
		repositories: realResources.repositories,
		readers: realResources.readers,
		secrets: realResources.secrets,
		buckets: realResources.buckets,
		caches: realResources.caches,
		rateLimits: realResources.rateLimits,
		locks: realResources.locks,
	};
	const contractBoundaries = checkContractBoundaries(
		program,
		root,
		enrichedManifest,
		realApiCalls,
		realPortCalls,
	);

	return { endpoints, ports, contractBoundaries, realResources };
}

function dedupeDiagnostics(
	items: readonly CompilerDiagnostic[],
): CompilerDiagnostic[] {
	const seen = new Map<string, CompilerDiagnostic>();
	for (const item of items) seen.set(JSON.stringify(item), item);
	return [...seen.values()];
}

/** Compare the design manifest against a baseline to flag durability and compatibility hazards. */
export function compareCompatibility(
	baseline: ApplicationManifest,
	manifest: ApplicationManifest,
): readonly CompatibilityWarning[] {
	const errorStatuses = (
		errors: ApplicationManifest["apis"][number]["errors"],
	) =>
		Object.fromEntries(
			Object.entries(errors ?? {}).map(([kind, error]) => [kind, error.status]),
		);
	const warnings: CompatibilityWarning[] = [];
	const currentByAddress = new Map(
		manifest.apis.map((api) => [api.address, api]),
	);
	const baselineAddresses = new Set(baseline.apis.map((ep) => ep.address));
	const addedBackgroundByName = new Map<string, string[]>();
	for (const api of manifest.apis) {
		if (!baselineAddresses.has(api.address) && api.background) {
			const list = addedBackgroundByName.get(api.name) ?? [];
			list.push(api.address);
			addedBackgroundByName.set(api.name, list);
		}
	}

	for (const prev of baseline.apis) {
		const curr = currentByAddress.get(prev.address);
		if (!curr) {
			if (prev.background) {
				const movedTo = addedBackgroundByName.get(prev.name)?.[0];
				warnings.push({
					kind: "removed_background_operation",
					severity: "breaking",
					address: prev.address,
					...(movedTo ? { movedTo } : {}),
					message: movedTo
						? `Background operation "${prev.address}" was removed (appears moved to "${movedTo}"). Pending jobs for "${prev.address}" will fail with contract_changed unless drained or retained during rollout.`
						: `Background operation "${prev.address}" was removed. Pending jobs for "${prev.address}" will fail with contract_changed unless drained first.`,
				});
			} else if (prev.expose) {
				warnings.push({
					kind: "removed_exposed_endpoint",
					severity: "breaking",
					address: prev.address,
					message: `Exposed endpoint "${prev.address}" (${prev.method} ${prev.path}) was removed; browser clients and callers will break.`,
				});
			} else {
				warnings.push({
					kind: "removed_endpoint",
					severity: "breaking",
					address: prev.address,
					message: `Endpoint "${prev.address}" was removed.`,
				});
			}
			continue;
		}
		if (prev.background && !curr.background) {
			warnings.push({
				kind: "disabled_background_operation",
				severity: "breaking",
				address: prev.address,
				message: `Background execution was disabled on "${prev.address}". Pending jobs will fail with contract_changed.`,
			});
		}
		if (
			prev.expose &&
			!curr.httpPending &&
			(!curr.expose || curr.method !== prev.method || curr.path !== prev.path)
		) {
			warnings.push({
				kind: "changed_http_route",
				severity: "breaking",
				address: prev.address,
				message: `HTTP route for "${prev.address}" changed from ${prev.method} ${prev.path} to ${curr.expose ? `${curr.method ?? "?"} ${curr.path ?? "?"}` : "unexposed"}.`,
			});
		}
		const report = (
			kind: CompatibilityWarning["kind"],
			severity: CompatibilityWarning["severity"],
			message: string,
		) => warnings.push({ kind, severity, address: prev.address, message });
		if (prev.mode !== curr.mode)
			report(
				"changed_operation_mode",
				"breaking",
				`Operation mode changed from ${prev.mode} to ${curr.mode}.`,
			);
		if (
			curr.background?.mode === "required" &&
			prev.background?.mode !== "required"
		)
			report(
				"required_background_execution",
				"breaking",
				"The operation now requires background execution. Direct calls will fail.",
			);
		if (
			prev.background &&
			curr.background &&
			!curr.contractUnknown &&
			prev.jobFingerprint !== curr.jobFingerprint
		)
			report(
				"changed_job_request",
				"breaking",
				"The queued request contract changed. Pending jobs will fail with contract_changed.",
			);
		if (
			prev.idempotency &&
			canonicalJson(prev.idempotency) !== canonicalJson(curr.idempotency)
		)
			report(
				"changed_idempotency",
				"breaking",
				"The idempotency key or operation changed. Existing retries may no longer replay their results.",
			);
		if (
			!curr.contractUnknown &&
			(canonicalJson(prev.request) !== canonicalJson(curr.request) ||
				canonicalJson(prev.response) !== canonicalJson(curr.response) ||
				canonicalJson(errorStatuses(prev.errors)) !==
					canonicalJson(errorStatuses(curr.errors)) ||
				prev.refined !== curr.refined)
		)
			report(
				"changed_wire_contract",
				"breaking",
				"The request, response, or declared errors changed. Review caller compatibility.",
			);
	}
	return warnings;
}

function checkWebConsumers(
	root: string,
	manifest: ApplicationManifest,
	designBrowserContent: string,
): readonly WebConsumerStatus[] {
	const results: WebConsumerStatus[] = [];
	const virtualBrowserPath = resolve(
		root,
		".telos",
		"gen",
		"~telos",
		"browser.ts",
	);

	for (const webApp of manifest.webApps) {
		const webDir = resolve(root, webApp.directory);
		const tsconfigPath = join(webDir, "tsconfig.json");
		if (!existsSync(tsconfigPath)) {
			results.push({
				name: webApp.name,
				directory: webApp.directory,
				status: "uncheckable",
				diagnostics: [
					{
						code: "TELOS_WEB_UNCHECKABLE",
						message: `No tsconfig.json found in web app directory "${webApp.directory}".`,
					},
				],
			});
			continue;
		}
		const { config, error } = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
		if (error) {
			results.push({
				name: webApp.name,
				directory: webApp.directory,
				status: "uncheckable",
				diagnostics: convertTsDiagnostics(root, [error]),
			});
			continue;
		}
		const parsed = ts.parseJsonConfigFileContent(
			config,
			ts.sys,
			dirname(tsconfigPath),
		);
		const opts: ts.CompilerOptions = { ...parsed.options, noEmit: true };
		const host = ts.createCompilerHost(opts);
		const origRead = host.readFile.bind(host);
		const origExists = host.fileExists.bind(host);
		host.readFile = (file) =>
			resolve(file) === virtualBrowserPath
				? designBrowserContent
				: origRead(file);
		host.fileExists = (file) =>
			resolve(file) === virtualBrowserPath || origExists(file);
		host.resolveModuleNames = (names, containingFile) =>
			names.map((name) => {
				if (name === "~telos/browser") {
					return {
						resolvedFileName: virtualBrowserPath,
						extension: ts.Extension.Ts,
						isExternalLibraryImport: false,
					};
				}
				return ts.resolveModuleName(name, containingFile, opts, host)
					.resolvedModule;
			});

		const program = ts.createProgram(parsed.fileNames, opts, host);
		const uncheckable: CompilerDiagnostic[] = [];
		const drifted: CompilerDiagnostic[] = [];
		for (const source of program.getSourceFiles()) {
			if (
				source.isDeclarationFile ||
				program.isSourceFileFromExternalLibrary(source) ||
				source.fileName.includes(`${sep}node_modules${sep}`)
			)
				continue;
			uncheckable.push(
				...convertTsDiagnostics(root, program.getSyntacticDiagnostics(source)),
			);
			for (const diag of program.getSemanticDiagnostics(source)) {
				if (diag.category !== ts.DiagnosticCategory.Error) continue;
				const converted = convertTsDiagnostics(root, [diag]);
				if (diag.code === 2307) uncheckable.push(...converted);
				else drifted.push(...converted);
			}
		}
		results.push({
			name: webApp.name,
			directory: webApp.directory,
			status:
				uncheckable.length > 0
					? "uncheckable"
					: drifted.length > 0
						? "drifted"
						: "ok",
			diagnostics: dedupeDiagnostics(
				uncheckable.length > 0 ? uncheckable : drifted,
			),
		});
	}
	return results;
}

/**
 * Write isolated design-mode test artifacts to `.telos/design/` without touching
 * runnable `.telos/gen/` build output, so `telos test --design` can run both
 * pure domain tests and degraded `useTestApp()` behavior tests.
 */
export function writeDesignArtifacts(
	root: string,
	result: DesignCompileResult,
): { readonly directory: string; readonly written: readonly string[] } {
	const directory = join(resolve(root), ".telos", "design");
	const telosDirectory = join(directory, "~telos");
	const runnableManifest: ApplicationManifest = {
		...result.manifest,
		apis: result.manifest.apis.filter((api) => !api.contractUnknown),
	};
	const httpManifest: ApplicationManifest = {
		...runnableManifest,
		apis: runnableManifest.apis.filter((api) => !api.httpPending),
	};
	const clientsContent =
		Object.entries(result.generated).find(([file]) =>
			file.endsWith("clients.ts"),
		)?.[1] ?? renderDesignClients(result.manifest);
	const browserContent =
		Object.entries(result.generated).find(([file]) =>
			file.endsWith("browser.ts"),
		)?.[1] ?? renderBrowser(result.manifest);

	const outputs: Record<string, string> = {
		[join(telosDirectory, "clients.ts")]: clientsContent,
		[join(telosDirectory, "browser.ts")]: browserContent,
		[join(telosDirectory, "server.ts")]: renderServer(
			runnableManifest,
			telosDirectory,
			resolve(root),
		),
		[join(telosDirectory, "http.ts")]: renderHttp(httpManifest),
		[join(directory, "manifest.json")]:
			`${JSON.stringify(runnableManifest, null, "\t")}\n`,
	};
	const written: string[] = [];
	for (const [path, content] of Object.entries(outputs)) {
		if (existsSync(path) && readFileSync(path, "utf8") === content) continue;
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content);
		written.push(path);
	}
	return { directory, written };
}

/**
 * Compile and validate the application's design slice in isolation from broken
 * handlers, repositories, and port adapters, then inspect implementation status
 * and catalog durability hazards without failing on implementation drift.
 */
export function compileDesign(
	root: string,
	options: CompileDesignOptions = {},
): DesignCompileResult {
	root = resolve(root);
	const files = discoverFiles(root);
	const compilerOptions = loadCompilerOptions(root);
	const behaviorTests = discoverBehaviorTests(root);
	const sourceCache: SourceCache = new Map();
	const { designRoots: appRoots, roots: realRoots } = initialApplicationProgram(
		root,
		files.app,
		compilerOptions,
		sourceCache,
	);
	const designRoots = [...appRoots, ...behaviorTests];
	const { projected } = projectDesignSources(
		root,
		designRoots,
		compilerOptions,
		false,
	);
	const { files: designSliceFiles } = projectDesignSources(
		root,
		designRoots,
		compilerOptions,
		true,
	);
	const diagnostics = new Diagnostics(root);

	// Pass 1: extract contracts directly from the design projection.
	const initial = createApplicationProgram(
		root,
		appRoots,
		compilerOptions,
		projected,
		sourceCache,
	);
	diagnostics.typescript(initial.getOptionsDiagnostics());
	diagnostics.typescript(initial.getGlobalDiagnostics());
	for (const source of applicationSources(initial)) {
		if (!designSliceFiles.has(resolve(source.fileName))) continue;
		diagnostics.typescript(initial.getSyntacticDiagnostics(source));
	}
	diagnostics.throwIfAny();

	const pass1Diagnostics = new Diagnostics(root);
	const pass1 = pass1Diagnostics.capture(
		"TELOS_COMPOSITION",
		initial.getSourceFile(files.app),
		() =>
			compileComposition(
				initial,
				root,
				files.app,
				pass1Diagnostics,
				false,
				true,
			),
	);
	if (!pass1) {
		diagnostics.items.push(...pass1Diagnostics.items);
		diagnostics.throwIfAny();
		throw new CompilationError(diagnostics.items);
	}

	const telosDirectory = join(root, ".telos", "gen", "~telos");
	const designClients = renderDesignClients(pass1);
	const designBrowser = renderBrowser(pass1);
	const generated: Record<string, string> = {
		[join(telosDirectory, "clients.ts")]: designClients,
		[join(telosDirectory, "browser.ts")]: designBrowser,
	};

	// Pass 2: typecheck the full design slice (including behavior tests) against design clients.
	const checked = createApplicationProgram(
		root,
		designRoots,
		compilerOptions,
		{ ...projected, ...generated },
		sourceCache,
	);
	const manifest =
		diagnostics.capture(
			"TELOS_COMPOSITION",
			checked.getSourceFile(files.app),
			() =>
				compileComposition(checked, root, files.app, diagnostics, false, true),
		) ?? pass1;

	// Refresh design clients if any legacy endpoint resolved richer types after pass 1.
	const finalBrowser = renderBrowser(manifest);
	const finalGenerated: Record<string, string> = {
		[join(telosDirectory, "clients.ts")]: renderDesignClients(manifest),
		[join(telosDirectory, "browser.ts")]: finalBrowser,
	};
	const verified =
		finalGenerated[join(telosDirectory, "clients.ts")] === designClients
			? checked
			: createApplicationProgram(
					root,
					designRoots,
					compilerOptions,
					{ ...projected, ...finalGenerated },
					sourceCache,
				);

	const contractUnknownFiles = new Set(
		manifest.apis
			.filter((api) => api.contractUnknown)
			.map((api) => resolve(root, api.file)),
	);
	for (const source of applicationSources(verified)) {
		const resolvedFile = resolve(source.fileName);
		const isGenerated = resolvedFile.includes(`${sep}.telos${sep}`);
		if (!isGenerated && !designSliceFiles.has(resolvedFile)) continue;
		const spans = isGenerated ? [] : implementationArgSpans(verified, source);
		const isUnknownContractFile = contractUnknownFiles.has(resolvedFile);
		const filtered = verified.getSemanticDiagnostics(source).filter((diag) => {
			if (isUnknownContractFile && diag.code === 2307) return false;
			const start = diag.start;
			if (start === undefined || spans.length === 0) return true;
			return !spans.some((span) => start >= span.start && start <= span.end);
		});
		diagnostics.typescript(filtered);
	}
	diagnostics.throwIfAny();

	const status = inspectImplementation(
		root,
		realRoots,
		manifest,
		compilerOptions,
		finalGenerated,
		new Map(),
	);

	const enrichedManifest: ApplicationManifest = {
		...manifest,
		databases: status.realResources.databases,
		repositories: status.realResources.repositories,
		readers: status.realResources.readers,
		secrets: status.realResources.secrets,
		buckets: status.realResources.buckets,
		caches: status.realResources.caches,
		rateLimits: status.realResources.rateLimits,
		locks: status.realResources.locks,
	};

	const compatibility = options.baselineManifest
		? compareCompatibility(options.baselineManifest, enrichedManifest)
		: [];
	const webConsumers = options.checkWeb
		? checkWebConsumers(root, enrichedManifest, finalBrowser)
		: [];

	return {
		manifest: enrichedManifest,
		behaviorTests: behaviorTests.map((file) =>
			relative(root, file).split("\\").join("/"),
		),
		endpoints: status.endpoints,
		ports: status.ports,
		compatibility,
		contractBoundaries: status.contractBoundaries,
		webConsumers,
		generated: finalGenerated,
	};
}
