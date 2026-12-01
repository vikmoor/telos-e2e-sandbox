import ts from "typescript";
import { type DependencyRoot, walkValueDependencies } from "./dependencies.ts";
import type { Diagnostics } from "./diagnostics.ts";
import { factoryOf, symbolAt, unalias } from "./symbols.ts";

/** Resolve a static initializer without evaluating code. */
function resolveValue(
	checker: ts.TypeChecker,
	node: ts.Expression,
	seen = new Set<ts.Node>(),
): ts.Expression {
	if (seen.has(node)) return node;
	seen.add(node);
	if (
		ts.isParenthesizedExpression(node) ||
		ts.isAsExpression(node) ||
		ts.isSatisfiesExpression(node)
	)
		return resolveValue(checker, node.expression, seen);
	if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
		const declaration = symbolAt(checker, node)?.valueDeclaration;
		if (
			declaration &&
			ts.isVariableDeclaration(declaration) &&
			declaration.initializer
		)
			return resolveValue(checker, declaration.initializer, seen);
	}
	return node;
}

function property(
	checker: ts.TypeChecker,
	node: ts.Expression | undefined,
	key: string,
): ts.Expression | undefined {
	if (!node) return;
	const value = resolveValue(checker, node);
	if (!ts.isObjectLiteralExpression(value)) return;
	for (const entry of value.properties) {
		if (
			(ts.isPropertyAssignment(entry) ||
				ts.isShorthandPropertyAssignment(entry)) &&
			(ts.isIdentifier(entry.name) || ts.isStringLiteral(entry.name)) &&
			entry.name.text === key
		)
			return ts.isPropertyAssignment(entry) ? entry.initializer : entry.name;
	}
}

/** Endpoint restrictions follow values and stop at registered data/boundary declarations. */
export function checkEndpointArchitecture(
	program: ts.Program,
	endpoints: readonly DependencyRoot[],
	registered: ReadonlySet<ts.Node>,
	diagnostics: Diagnostics,
): void {
	const checker = program.getTypeChecker();
	const drizzleSymbols = new Set<ts.Symbol>();
	const schemaSymbols = new Set<ts.Symbol>();
	// Resolve package exports by symbol so re-exports and import aliases retain their meaning.
	for (const source of program.getSourceFiles()) {
		if (
			source.isDeclarationFile ||
			program.isSourceFileFromExternalLibrary(source)
		)
			continue;
		const collect = (node: ts.Node): void => {
			const specifier =
				ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
					? node.moduleSpecifier
					: ts.isCallExpression(node) &&
							node.expression.kind === ts.SyntaxKind.ImportKeyword
						? node.arguments[0]
						: undefined;
			if (
				specifier &&
				ts.isStringLiteralLike(specifier) &&
				(specifier.text === "drizzle-orm" ||
					specifier.text.startsWith("drizzle-orm/"))
			) {
				const module = checker.getSymbolAtLocation(specifier);
				if (module) {
					drizzleSymbols.add(unalias(checker, module));
					for (const exported of checker.getExportsOfModule(module))
						drizzleSymbols.add(unalias(checker, exported));
				}
			}
			ts.forEachChild(node, collect);
		};
		collect(source);
	}
	const addSchema = (expression: ts.Expression): void => {
		const symbol = symbolAt(checker, expression);
		if (symbol) schemaSymbols.add(symbol);
		const value = resolveValue(checker, expression);
		if (ts.isObjectLiteralExpression(value)) {
			for (const entry of value.properties) {
				const target = ts.isShorthandPropertyAssignment(entry)
					? entry.name
					: ts.isPropertyAssignment(entry)
						? entry.initializer
						: undefined;
				if (target) {
					const symbol = symbolAt(checker, target);
					if (symbol) schemaSymbols.add(symbol);
				}
			}
		} else {
			// Namespace schemas and statically typed schema maps expose their table symbols.
			for (const member of checker
				.getTypeAtLocation(expression)
				.getProperties())
				schemaSymbols.add(unalias(checker, member));
		}
	};
	for (const node of registered) {
		if (ts.isCallExpression(node) && factoryOf(program, node) === "database") {
			const schema = property(checker, node.arguments[1], "schema");
			if (schema) addSchema(schema);
		}
	}
	const isBoundary = (
		expression: ts.Expression,
		seen = new Set<ts.Node>(),
	): boolean => {
		if (seen.has(expression)) return false;
		seen.add(expression);
		const value = resolveValue(checker, expression);
		if (
			ts.isPropertyAccessExpression(value) ||
			ts.isElementAccessExpression(value)
		) {
			const receiver = resolveValue(checker, value.expression);
			const key = ts.isPropertyAccessExpression(value)
				? value.name.text
				: value.argumentExpression &&
						ts.isStringLiteralLike(value.argumentExpression)
					? value.argumentExpression.text
					: undefined;
			if (
				key === "unitOfWork" &&
				ts.isCallExpression(receiver) &&
				factoryOf(program, receiver) === "database" &&
				registered.has(receiver)
			)
				return true;
			return isBoundary(value.expression, seen);
		}
		return (
			ts.isCallExpression(value) &&
			registered.has(value) &&
			["repository", "reader", "port", "mailer", "auditLog"].includes(
				factoryOf(program, value) ?? "",
			)
		);
	};
	walkValueDependencies(program, endpoints, (node, label) => {
		if (
			(ts.isIdentifier(node) ||
				ts.isPropertyAccessExpression(node) ||
				ts.isElementAccessExpression(node)) &&
			isBoundary(node)
		)
			return false;
		if (ts.isCallExpression(node)) {
			const factory = factoryOf(program, node);
			if (
				factory &&
				["repository", "reader", "port", "mailer", "auditLog"].includes(
					factory,
				) &&
				registered.has(node)
			)
				return false;
			if (factory === "database") {
				diagnostics.add(
					"TELOS_FEATURE_IMPORT",
					`${label} reaches a database handle directly.`,
					node,
					"Reach data through a registered repository, reader, or port.",
				);
				return false;
			}
		}
		const symbol =
			ts.isIdentifier(node) ||
			ts.isPropertyAccessExpression(node) ||
			ts.isStringLiteralLike(node)
				? symbolAt(checker, node)
				: undefined;
		if (symbol && (drizzleSymbols.has(symbol) || schemaSymbols.has(symbol))) {
			diagnostics.add(
				"TELOS_FEATURE_IMPORT",
				`${label} reaches ${schemaSymbols.has(symbol) ? "a schema value" : "Drizzle"} directly.`,
				node,
				"Move data access into a registered repository or reader; filenames do not grant access.",
			);
			return false;
		}
	});
}
