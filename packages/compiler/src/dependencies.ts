import { sep } from "node:path";
import ts from "typescript";
import { literalValue } from "./ast.ts";
import type { Diagnostics } from "./diagnostics.ts";
import { factoryOf, symbolAt, unalias } from "./symbols.ts";

export type DependencyRoot = { readonly node: ts.Node; readonly label: string };
const resourceKeys = {
	database: "databases",
	port: "ports",
	repository: "repositories",
	reader: "readers",
	secret: "secrets",
} as const;

/** Traverse statically reachable value declarations, honoring semantic boundaries. */
export function walkValueDependencies(
	program: ts.Program,
	roots: readonly DependencyRoot[],
	onNode: (node: ts.Node, label: string) => boolean | undefined,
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
	const visit = (node: ts.Node, label: string): void => {
		if (
			seen.has(node) ||
			!local(node) ||
			ts.isTypeNode(node) ||
			ts.isImportDeclaration(node) ||
			ts.isExportDeclaration(node)
		)
			return;
		seen.add(node);
		if (onNode(node, label) === false) return;
		if (ts.isCallExpression(node)) {
			if (factoryOf(program, node)) {
				for (const argument of node.arguments) visit(argument, label);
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
						visit(source, label);
						const module = checker.getSymbolAtLocation(source);
						for (const exported of module
							? checker.getExportsOfModule(module)
							: []) {
							const symbol = unalias(checker, exported);
							for (const declaration of symbol.declarations ?? [])
								visit(declaration, label);
						}
					}
				}
			}
		}
		if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
			const symbol = symbolAt(checker, node);
			for (const declaration of symbol?.declarations ?? []) {
				if (
					ts.isSourceFile(declaration) &&
					ts.isIdentifier(node) &&
					ts.isPropertyAccessExpression(node.parent) &&
					node.parent.expression === node
				)
					continue;
				if (ts.isVariableDeclaration(declaration)) {
					if (declaration.initializer) visit(declaration.initializer, label);
				} else if (ts.isBindingElement(declaration)) {
					let parent: ts.Node = declaration.parent;
					while (!ts.isVariableDeclaration(parent) && parent.parent)
						parent = parent.parent;
					if (ts.isVariableDeclaration(parent) && parent.initializer)
						visit(parent.initializer, label);
				} else if (
					!ts.isImportSpecifier(declaration) &&
					!ts.isImportClause(declaration) &&
					!ts.isNamespaceImport(declaration)
				)
					visit(declaration, label);
			}
		}
		ts.forEachChild(node, (child) => visit(child, label));
	};
	for (const root of roots) visit(root.node, root.label);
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
