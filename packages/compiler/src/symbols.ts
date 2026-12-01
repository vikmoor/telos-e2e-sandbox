import ts from "typescript";

export const factories = {
	defineApplication: "app",
	defineModule: "module",
	query: "api",
	command: "api",
	rawHttp: "api",
	schedule: "schedules",
	database: "database",
	bucket: "bucket",
	fileCollection: "files",
	auditLog: "audit",
	cache: "cache",
	rateLimit: "coordination",
	lock: "coordination",
	mailer: "email",
	port: "port",
	repository: "repository",
	reader: "reader",
	secret: "secret",
	topic: "events",
	subscription: "events",
	webApp: "web",
} as const;
export type Factory =
	| Exclude<keyof typeof factories, "query" | "command" | "rawHttp">
	| "api";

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
	if (!actual || !Object.hasOwn(factories, actual.name)) return undefined;
	const name = actual.name as keyof typeof factories;
	if (actual !== packageExport(program, node, `telos/${factories[name]}`, name))
		return undefined;
	if (name === "query" || name === "command" || name === "rawHttp")
		return "api";
	return name;
}

export function packageExport(
	program: ts.Program,
	node: ts.Node,
	specifier: string,
	name: string,
): ts.Symbol | undefined {
	const checker = program.getTypeChecker();
	const module = ts.resolveModuleName(
		specifier,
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
	return expected && unalias(checker, expected);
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
