import ts from "typescript";
import { walkValueDependencies } from "./dependencies.ts";
import type { Diagnostics } from "./diagnostics.ts";
import type { ApiManifest } from "./model.ts";
import { factoryOf, symbolAt } from "./symbols.ts";

/** Follow concrete repository methods and generated clients, without treating every
 * method on a repository as called. Ports remain opaque external boundaries.
 */
export function checkQueryEffects(
	program: ts.Program,
	apis: readonly ApiManifest[],
	endpoints: ReadonlyMap<string, ts.CallExpression>,
	diagnostics: Diagnostics,
): void {
	const checker = program.getTypeChecker();
	const modes = new Map(
		[...endpoints].map(([address, call]) => [
			call,
			apis.find((api) => api.address === address)?.mode,
		]),
	);
	const clients = new Map<ts.Symbol, ApiManifest>();
	for (const source of program.getSourceFiles()) {
		if (!source.fileName.replaceAll("\\", "/").endsWith("/~telos/clients.ts"))
			continue;
		const file = checker.getSymbolAtLocation(source);
		if (!file) continue;
		for (const module of checker.getExportsOfModule(file)) {
			const type = checker.getTypeOfSymbolAtLocation(module, source);
			for (const property of type.getProperties()) {
				const api = apis.find(
					(api) =>
						api.module.replace(/[^A-Za-z0-9_]/gu, "_") === module.name &&
						api.name === property.name,
				);
				if (api) clients.set(property, api);
			}
		}
	}
	const resolve = (
		node: ts.Expression,
		seen = new Set<ts.Node>(),
	): ts.Expression => {
		if (seen.has(node)) return node;
		seen.add(node);
		if (
			ts.isParenthesizedExpression(node) ||
			ts.isAsExpression(node) ||
			ts.isSatisfiesExpression(node)
		)
			return resolve(node.expression, seen);
		const declaration = symbolAt(checker, node)?.valueDeclaration;
		if (
			declaration &&
			ts.isVariableDeclaration(declaration) &&
			declaration.initializer
		)
			return resolve(declaration.initializer, seen);
		return node;
	};
	const member = (
		node: ts.Expression,
	): { receiver: ts.Expression; name: string } | undefined => {
		if (ts.isPropertyAccessExpression(node))
			return { receiver: node.expression, name: node.name.text };
		if (
			ts.isElementAccessExpression(node) &&
			ts.isStringLiteralLike(node.argumentExpression)
		)
			return { receiver: node.expression, name: node.argumentExpression.text };
	};
	for (const api of apis.filter((api) => api.mode === "query")) {
		const root = endpoints.get(api.address)?.arguments[1];
		if (!root) continue;
		const visited = new Set<ts.Node>();
		const report = (node: ts.Node, action: string) =>
			diagnostics.add(
				"TELOS_QUERY_WRITE",
				`Query ${api.address} cannot ${action}.`,
				node,
				"Move the write to a command; use readers or read-only repository methods here.",
			);
		const walk = (node: ts.Node): void =>
			walkValueDependencies(
				program,
				[{ node, label: api.address }],
				(current) => {
					if (visited.has(current)) return false;
					visited.add(current);
					if (!ts.isCallExpression(current)) return;
					const factory = factoryOf(program, current);
					if (factory === "port") return false;
					if (factory === "repository") return false; // individual method calls are followed below
					if (factory === "api") {
						if (modes.get(current) !== "query")
							report(current, "invoke a command or raw endpoint");
						return false;
					}
					const target = resolve(current.expression);
					const access = member(target);
					const client =
						clients.get(symbolAt(checker, target) as ts.Symbol) ??
						(access?.name === "enqueue"
							? clients.get(
									symbolAt(checker, resolve(access.receiver)) as ts.Symbol,
								)
							: undefined);
					if (client) {
						if (client.mode !== "query" || access?.name === "enqueue")
							report(
								current,
								`invoke ${client.address}${access?.name === "enqueue" ? ".enqueue" : ""}`,
							);
						for (const argument of current.arguments) walk(argument);
						return false;
					}
					if (
						ts.isCallExpression(target) &&
						factoryOf(program, target) === "api"
					) {
						if (modes.get(target) !== "query")
							report(current, "invoke a command or raw endpoint");
						for (const argument of current.arguments) walk(argument);
						return false;
					}
					if (!access) return;
					const receiver = resolve(access.receiver);
					if (!ts.isCallExpression(receiver)) return;
					const receiverKind = factoryOf(program, receiver);
					if (
						receiverKind === "database" &&
						[
							"insert",
							"update",
							"delete",
							"execute",
							"refreshMaterializedView",
						].includes(access.name)
					) {
						report(current, `call database.${access.name}()`);
						return false;
					}
					if (receiverKind === "repository") {
						if (["insert", "update", "delete"].includes(access.name))
							report(current, `call repository.${access.name}()`);
						else if (access.name !== "find") {
							const declaration =
								checker.getResolvedSignature(current)?.declaration;
							if (declaration) walk(declaration);
						}
						for (const argument of current.arguments) walk(argument);
						return false;
					}
				},
			);
		walk(root);
	}
}
