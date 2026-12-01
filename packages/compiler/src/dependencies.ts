import { sep } from "node:path";
import ts from "typescript";
import { literalValue, staticObjectEntries } from "./ast.ts";
import type { Diagnostics } from "./diagnostics.ts";
import { factoryOf, symbolAt, unalias } from "./symbols.ts";

export type DependencyRoot = { readonly node: ts.Node; readonly label: string };
/** All application callbacks that execute on an invocation, including scope checks on cache hits. */
export function operationRoots(
	checker: ts.TypeChecker,
	call: ts.CallExpression,
	address: string,
): DependencyRoot[] {
	const handler = call.arguments.at(-1);
	const roots = handler ? [{ node: handler, label: address }] : [];
	if (call.arguments.length === 2 && call.arguments[0]) {
		const options = staticObjectEntries(checker, call.arguments[0], address);
		for (const kind of ["cache", "rateLimit"]) {
			const policy = options.get(kind);
			const scope =
				policy && staticObjectEntries(checker, policy, address).get("scope");
			if (scope) roots.push({ node: scope, label: address });
		}
	}
	return roots;
}
const resourceKeys = {
	auditLog: "auditLogs",
	topic: "topics",
	subscription: "subscriptions",
	database: "databases",
	port: "ports",
	repository: "repositories",
	reader: "readers",
	secret: "secrets",
	bucket: "buckets",
	cache: "caches",
	rateLimit: "rateLimits",
	lock: "locks",
	mailer: "mailers",
} as const;

/** Traverse statically reachable value declarations, honoring semantic boundaries. */
export function walkValueDependencies(
	program: ts.Program,
	roots: readonly DependencyRoot[],
	onNode: (
		node: ts.Node,
		label: string,
		via: readonly ts.CallExpression[],
	) => boolean | undefined,
): void {
	const checker = program.getTypeChecker();
	const seen = new Set<ts.Node>();
	const local = (node: ts.Node): boolean => {
		const source = node.getSourceFile();
		return (
			!source.isDeclarationFile &&
			!program.isSourceFileFromExternalLibrary(source) &&
			!source.fileName.includes(`${sep}.telos${sep}`) &&
			!source.fileName.includes(`${sep}node_modules${sep}`)
		);
	};
	const visit = (
		node: ts.Node,
		label: string,
		via: readonly ts.CallExpression[],
	): void => {
		if (
			seen.has(node) ||
			!local(node) ||
			ts.isTypeNode(node) ||
			ts.isImportDeclaration(node) ||
			ts.isExportDeclaration(node)
		)
			return;
		seen.add(node);
		if (onNode(node, label, via) === false) return;
		if (ts.isCallExpression(node)) {
			const factory = factoryOf(program, node);
			// A topic refers to its owning database as metadata. Publishing reaches
			// the database transaction through the runtime, not through that handle.
			if (factory === "topic") return;
			if (factory) {
				for (const argument of node.arguments) visit(argument, label, via);
				return;
			}
			if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
				const specifier = node.arguments[0];
				if (specifier && ts.isStringLiteralLike(specifier)) {
					const resolved = ts.resolveModuleName(
						specifier.text,
						node.getSourceFile().fileName,
						program.getCompilerOptions(),
						ts.sys,
					).resolvedModule;
					const source =
						resolved && program.getSourceFile(resolved.resolvedFileName);
					if (source) {
						visit(source, label, via);
						const module = checker.getSymbolAtLocation(source);
						for (const exported of module
							? checker.getExportsOfModule(module)
							: []) {
							const symbol = unalias(checker, exported);
							for (const declaration of symbol.declarations ?? [])
								visit(declaration, label, via);
						}
					}
				}
			}
		}
		if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
			const symbol = symbolAt(checker, node);
			const through =
				ts.isCallExpression(node.parent) && node.parent.expression === node
					? [...via, node.parent]
					: via;
			for (const declaration of symbol?.declarations ?? []) {
				if (
					ts.isSourceFile(declaration) &&
					ts.isIdentifier(node) &&
					ts.isPropertyAccessExpression(node.parent) &&
					node.parent.expression === node
				)
					continue;
				if (ts.isVariableDeclaration(declaration)) {
					if (declaration.initializer)
						visit(declaration.initializer, label, through);
				} else if (ts.isBindingElement(declaration)) {
					let parent: ts.Node = declaration.parent;
					while (!ts.isVariableDeclaration(parent) && parent.parent)
						parent = parent.parent;
					if (ts.isVariableDeclaration(parent) && parent.initializer)
						visit(parent.initializer, label, through);
				} else if (
					!ts.isImportSpecifier(declaration) &&
					!ts.isImportClause(declaration) &&
					!ts.isNamespaceImport(declaration)
				)
					visit(declaration, label, through);
			}
		}
		ts.forEachChild(node, (child) => visit(child, label, via));
	};
	for (const root of roots) visit(root.node, root.label, []);
}

/** Check resources without granting registration implicitly. */
export function checkResourceRegistrations(
	program: ts.Program,
	roots: readonly DependencyRoot[],
	registered: ReadonlySet<ts.Node>,
	diagnostics: Diagnostics,
): void {
	walkValueDependencies(program, roots, (node, label): boolean | undefined => {
		if (!ts.isCallExpression(node)) return;
		const factory = factoryOf(program, node);
		if (!factory) return;
		if (factory in resourceKeys && !registered.has(node)) {
			const nameNode = node.arguments[0];
			const name =
				nameNode && ts.isStringLiteralLike(nameNode)
					? String(literalValue(nameNode, "Resource name"))
					: factory;
			diagnostics.add(
				"TELOS_RESOURCE_UNREGISTERED",
				`${factory} "${name}" is reachable from ${label} but is not registered.`,
				node,
				`Export the declaration and add it to its owning module's ${resourceKeys[factory as keyof typeof resourceKeys]} array.`,
			);
		}
	});
}
