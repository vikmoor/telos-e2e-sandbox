import ts from "typescript";
import { type DependencyRoot, walkValueDependencies } from "./dependencies.ts";
import type { Diagnostics } from "./diagnostics.ts";
import { factoryOf, symbolAt } from "./symbols.ts";

/** Handler ownership follows registered operation arguments, not filenames or folders. */
export function checkHandlerBoundaries(
	program: ts.Program,
	endpoints: ReadonlyMap<string, ts.CallExpression>,
	roots: readonly DependencyRoot[],
	diagnostics: Diagnostics,
): void {
	const checker = program.getTypeChecker();
	const implementation = (
		node: ts.Expression,
		seen = new Set<ts.Node>(),
	): ts.Node | undefined => {
		if (seen.has(node)) return;
		seen.add(node);
		if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return node;
		if (
			ts.isParenthesizedExpression(node) ||
			ts.isAsExpression(node) ||
			ts.isSatisfiesExpression(node)
		)
			return implementation(node.expression, seen);
		const symbol = symbolAt(checker, node);
		for (const declaration of symbol?.declarations ?? []) {
			if (
				(ts.isFunctionDeclaration(declaration) ||
					ts.isMethodDeclaration(declaration)) &&
				declaration.body
			)
				return declaration;
			if (ts.isVariableDeclaration(declaration) && declaration.initializer)
				return implementation(declaration.initializer, seen);
		}
		// Runtime-created callbacks cannot be identified as a distinct static implementation.
		return undefined;
	};
	const owners = new Map<
		ts.Node,
		{ call: ts.CallExpression; address: string }
	>();
	for (const [address, call] of endpoints) {
		const argument = call.arguments.at(-1);
		if (!argument) continue;
		const handler = implementation(argument);
		if (!handler) continue;
		const previous = owners.get(handler);
		if (previous && previous.call !== call) {
			diagnostics.add(
				"TELOS_HANDLER_BOUNDARY",
				`Handler for ${previous.address} is also registered by ${address}.`,
				argument,
				"Give each endpoint its own handler; extract shared business logic into an ordinary helper.",
			);
		} else owners.set(handler, { call, address });
	}
	// Separate traversals preserve ownership even when endpoints share helpers.
	for (const root of roots) {
		walkValueDependencies(program, [root], (node, label) => {
			// Calling an operation wrapper preserves runtime policy. Do not enter its private handler.
			if (
				ts.isCallExpression(node) &&
				factoryOf(program, node) === "api" &&
				node !== root.node
			)
				return false;
			const referenced =
				ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)
					? implementation(node)
					: undefined;
			const owner = owners.get(referenced ?? node);
			if (owner && owner.call !== root.node) {
				diagnostics.add(
					"TELOS_HANDLER_BOUNDARY",
					`${label} reaches the implementation handler of ${owner.address} directly.`,
					node,
					`Call ${owner.address} through the generated client (or .enqueue), rather than importing its handler.`,
				);
				return false;
			}
		});
	}
}
