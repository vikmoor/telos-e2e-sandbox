import ts from "typescript";
import { symbolAt } from "./symbols.ts";

/** Resolve const aliases (including imports) without evaluating application code. */
function staticExpression(
	checker: ts.TypeChecker,
	expression: ts.Expression,
	context: string,
	active: Set<ts.Node>,
): ts.Expression {
	if (active.has(expression))
		throw new Error(`${context} contains a cyclic static reference.`);
	active.add(expression);
	const inner = unwrap(expression);
	if (ts.isIdentifier(inner) || ts.isPropertyAccessExpression(inner)) {
		const symbol = symbolAt(checker, inner);
		const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
		if (
			!declaration ||
			!ts.isVariableDeclaration(declaration) ||
			!declaration.initializer ||
			!(ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const)
		) {
			throw new Error(`${context} must reference a const literal declaration.`);
		}
		return staticExpression(checker, declaration.initializer, context, active);
	}
	return inner;
}

/** Static object fields, with unambiguous spreads and shorthand properties. */
export function staticObjectEntries(
	checker: ts.TypeChecker,
	expression: ts.Expression,
	context: string,
	active = new Set<ts.Node>(),
): Map<string, ts.Expression> {
	const seen = new Set(active);
	const inner = staticExpression(checker, expression, context, seen);
	if (!ts.isObjectLiteralExpression(inner))
		throw new Error(
			`${context} must be an object literal or a const reference to one.`,
		);
	const entries = new Map<string, ts.Expression>();
	const add = (key: string, value: ts.Expression) => {
		if (entries.has(key))
			throw new Error(
				`${context} contains duplicate key "${key}". Remove the ambiguous override.`,
			);
		entries.set(key, value);
	};
	for (const property of inner.properties) {
		if (ts.isSpreadAssignment(property)) {
			for (const [key, value] of staticObjectEntries(
				checker,
				property.expression,
				context,
				seen,
			))
				add(key, value);
		} else if (
			(ts.isPropertyAssignment(property) ||
				ts.isShorthandPropertyAssignment(property)) &&
			(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
		) {
			add(
				property.name.text,
				ts.isPropertyAssignment(property)
					? property.initializer
					: property.name,
			);
		} else
			throw new Error(
				`${context} supports only named literal properties and const object spreads.`,
			);
	}
	return entries;
}

export function staticLiteralObject(
	checker: ts.TypeChecker,
	expression: ts.Expression,
	context: string,
	ignore: readonly string[] = [],
	active = new Set<ts.Node>(),
): LiteralObject {
	if (active.has(expression))
		throw new Error(`${context} contains a cyclic static reference.`);
	const next = new Set(active).add(expression);
	const out: Record<string, LiteralValue> = Object.create(null);
	for (const [key, value] of staticObjectEntries(
		checker,
		expression,
		context,
	)) {
		if (ignore.includes(key)) continue;
		const inner = staticExpression(
			checker,
			value,
			`${context}.${key}`,
			new Set(),
		);
		out[key] = ts.isObjectLiteralExpression(inner)
			? staticLiteralObject(checker, value, `${context}.${key}`, [], next)
			: ts.isArrayLiteralExpression(inner)
				? inner.elements.map((element, index) => {
						if (ts.isSpreadElement(element) || ts.isOmittedExpression(element))
							throw new Error(
								`${context}.${key} cannot contain spreads or holes.`,
							);
						return literalValue(
							staticExpression(
								checker,
								element,
								`${context}.${key}[${index}]`,
								new Set(),
							),
							`${context}.${key}[${index}]`,
						);
					})
				: literalValue(inner, `${context}.${key}`);
	}
	return out;
}

export type Literal = string | number | boolean;
export type LiteralValue = Literal | readonly Literal[] | LiteralObject;
export type LiteralObject = { readonly [key: string]: LiteralValue };

/** The expression of `export default <expression>`, if present. */
export function defaultExport(
	source: ts.SourceFile,
): ts.Expression | undefined {
	for (const statement of source.statements) {
		if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
			return statement.expression;
		}
	}
	return undefined;
}

/** `name(...)` call when the callee is the bare identifier `name`. */
export function callOf(
	expression: ts.Expression,
	name: string,
): ts.CallExpression | undefined {
	const inner = unwrap(expression);
	if (
		ts.isCallExpression(inner) &&
		ts.isIdentifier(inner.expression) &&
		inner.expression.text === name
	) {
		return inner;
	}
	return undefined;
}

function unwrap(expression: ts.Expression): ts.Expression {
	let current = expression;
	while (
		ts.isParenthesizedExpression(current) ||
		ts.isAsExpression(current) ||
		ts.isSatisfiesExpression(current)
	) {
		current = current.expression;
	}
	return current;
}

export function literalValue(
	expression: ts.Expression,
	context: string,
): Literal {
	const inner = unwrap(expression);
	if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) {
		return inner.text;
	}
	if (ts.isNumericLiteral(inner)) return Number(inner.text);
	if (inner.kind === ts.SyntaxKind.TrueKeyword) return true;
	if (inner.kind === ts.SyntaxKind.FalseKeyword) return false;
	throw new Error(`${context} must be a string, number, or boolean literal.`);
}

/** Parse an object literal whose values are literals or nested object literals. */
export function literalObject(
	expression: ts.Expression,
	context: string,
	options: { readonly ignore?: readonly string[] } = {},
): LiteralObject {
	const inner = unwrap(expression);
	if (!ts.isObjectLiteralExpression(inner)) {
		throw new Error(`${context} must be an inline object literal.`);
	}
	const out: Record<string, LiteralValue> = {};
	for (const property of inner.properties) {
		if (!ts.isPropertyAssignment(property)) {
			throw new Error(`${context} may only contain \`key: literal\` entries.`);
		}
		const key = ts.isIdentifier(property.name)
			? property.name.text
			: ts.isStringLiteral(property.name)
				? property.name.text
				: undefined;
		if (key === undefined) {
			throw new Error(`${context} has an unsupported property name.`);
		}
		if (options.ignore?.includes(key)) continue;
		const value = property.initializer;
		out[key] = ts.isObjectLiteralExpression(value)
			? literalObject(value, `${context}.${key}`)
			: literalValue(value, `${context}.${key}`);
	}
	return out;
}

export function locationOf(node: ts.Node): string {
	const source = node.getSourceFile();
	const { line, character } = source.getLineAndCharacterOfPosition(
		node.getStart(),
	);
	return `${source.fileName}:${line + 1}:${character + 1}`;
}

/** Read one property of an object literal as a literal, ignoring every other property. */
export function literalProperty(
	expression: ts.Expression,
	key: string,
	context: string,
): Literal | undefined {
	const inner = unwrap(expression);
	if (!ts.isObjectLiteralExpression(inner)) {
		throw new Error(`${context} must be an inline object literal.`);
	}
	for (const property of inner.properties) {
		if (!ts.isPropertyAssignment(property)) continue;
		const name = ts.isIdentifier(property.name)
			? property.name.text
			: ts.isStringLiteral(property.name)
				? property.name.text
				: undefined;
		if (name === key)
			return literalValue(property.initializer, `${context}.${key}`);
	}
	return undefined;
}
