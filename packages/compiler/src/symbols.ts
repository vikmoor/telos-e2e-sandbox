import ts from "typescript";

export const factories = {
	defineApplication: "app",
	defineModule: "module",
	api: "api",
	database: "database",
	port: "port",
	repository: "repository",
	reader: "reader",
	secret: "secret",
	webApp: "web",
} as const;
export type Factory = keyof typeof factories;

export function unalias(checker: ts.TypeChecker, symbol: ts.Symbol): ts.Symbol {
	return symbol.flags & ts.SymbolFlags.Alias
		? checker.getAliasedSymbol(symbol)
		: symbol;
}
export function symbolAt(
	checker: ts.TypeChecker,
	node: ts.Node,
): ts.Symbol | undefined {
	const target =
		ts.isIdentifier(node) && ts.isShorthandPropertyAssignment(node.parent)
			? node.parent
			: node;
	const symbol = ts.isShorthandPropertyAssignment(target)
		? checker.getShorthandAssignmentValueSymbol(target)
		: checker.getSymbolAtLocation(target);
	return symbol && unalias(checker, symbol);
}

/** Compare the resolved factory symbol, including aliases and barrel re-exports. */
export function factoryOf(
	program: ts.Program,
	node: ts.CallExpression,
): Factory | undefined {
	const checker = program.getTypeChecker();
	const actual = symbolAt(checker, node.expression);
	if (!actual || !(actual.name in factories)) return undefined;
	const name = actual.name as Factory;
	const module = ts.resolveModuleName(
		`telos/${factories[name]}`,
		node.getSourceFile().fileName,
		program.getCompilerOptions(),
		ts.sys,
	).resolvedModule;
	const source = module && program.getSourceFile(module.resolvedFileName);
	const moduleSymbol = source && checker.getSymbolAtLocation(source);
	const expected =
		moduleSymbol &&
		checker
			.getExportsOfModule(moduleSymbol)
			.find((entry) => entry.name === name);
	return expected && actual === unalias(checker, expected) ? name : undefined;
}

/** Check whether a call invokes a specific helper exported from `telos/api` (such as `type` or `unimplemented`). */
export function isApiHelper(
	program: ts.Program,
	expression: ts.Expression,
	name: "type" | "unimplemented",
): boolean {
	let current = expression;
	while (
		ts.isParenthesizedExpression(current) ||
		ts.isAsExpression(current) ||
		ts.isSatisfiesExpression(current)
	)
		current = current.expression;
	const checker = program.getTypeChecker();
	const resolveCall = (
		node: ts.Expression,
		seen = new Set<ts.Node>(),
	): ts.CallExpression | undefined => {
		if (seen.has(node)) return undefined;
		seen.add(node);
		if (ts.isCallExpression(node)) return node;
		if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
			const declaration = symbolAt(checker, node)?.valueDeclaration;
			if (
				declaration &&
				ts.isVariableDeclaration(declaration) &&
				declaration.initializer
			)
				return resolveCall(declaration.initializer, seen);
		}
		return undefined;
	};
	const call = resolveCall(current);
	if (!call) return false;
	const actual = symbolAt(checker, call.expression);
	if (!actual || actual.name !== name) return false;
	const module = ts.resolveModuleName(
		"telos/api",
		call.getSourceFile().fileName,
		program.getCompilerOptions(),
		ts.sys,
	).resolvedModule;
	const source = module && program.getSourceFile(module.resolvedFileName);
	const moduleSymbol = source && checker.getSymbolAtLocation(source);
	const expected =
		moduleSymbol &&
		checker
			.getExportsOfModule(moduleSymbol)
			.find((entry) => entry.name === name);
	return Boolean(expected && actual === unalias(checker, expected));
}
