import { dirname, relative, resolve } from "node:path";
import ts from "typescript";
import { checkEndpointArchitecture } from "./architecture.ts";
import { defaultExport, literalProperty, literalValue } from "./ast.ts";
import {
	checkCrossModuleTypeImports,
	checkPureDomain,
	checkResourceOwnership,
	type ResourceOwner,
} from "./boundaries.ts";
import { ContractUnknownError, compileEndpoint } from "./contracts.ts";
import {
	checkResourceRegistrations,
	type DependencyRoot,
	walkValueDependencies,
} from "./dependencies.ts";
import { CompilationError, Diagnostics } from "./diagnostics.ts";
import { checkHandlerBoundaries } from "./handler-boundaries.ts";
import type {
	ApiManifest,
	ApplicationManifest,
	DatabaseManifest,
	ModuleManifest,
	NamedDeclaration,
	PortManifest,
	RuntimeManifest,
	WebAppManifest,
} from "./model.ts";
import { checkQueryEffects } from "./query-effects.ts";
import {
	type Factory,
	factoryOf,
	isApiHelper,
	unalias as resolveAlias,
	symbolAt as resolveSymbol,
} from "./symbols.ts";

/** Enforce declared module `dependsOn` boundaries per endpoint root so shared helpers are attributed accurately. */
function checkModuleDependencies(
	program: ts.Program,
	modules: readonly ModuleManifest[],
	apis: readonly ApiManifest[],
	endpoints: ReadonlyMap<string, ts.CallExpression>,
	diagnostics: Diagnostics,
): void {
	const checker = program.getTypeChecker();
	const allowedByModule = new Map<string, ReadonlySet<string>>();
	for (const mod of modules) {
		if (mod.dependsOn !== undefined) {
			allowedByModule.set(mod.name, new Set(mod.dependsOn));
		}
	}
	if (allowedByModule.size === 0) return;

	const clients = new Map<ts.Symbol, ApiManifest>();
	for (const source of program.getSourceFiles()) {
		if (!source.fileName.replaceAll("\\", "/").endsWith("/~telos/clients.ts"))
			continue;
		const file = checker.getSymbolAtLocation(source);
		if (!file) continue;
		for (const moduleExport of checker.getExportsOfModule(file)) {
			const type = checker.getTypeOfSymbolAtLocation(moduleExport, source);
			for (const property of type.getProperties()) {
				const api = apis.find(
					(entry) =>
						entry.module.replace(/[^A-Za-z0-9_]/gu, "_") ===
							moduleExport.name && entry.name === property.name,
				);
				if (api) clients.set(property, api);
			}
		}
	}

	for (const api of apis) {
		const allowed = allowedByModule.get(api.module);
		if (!allowed) continue;
		const handler = endpoints.get(api.address)?.arguments[1];
		if (!handler) continue;
		walkValueDependencies(
			program,
			[{ node: handler, label: api.address }],
			(node) => {
				if (
					ts.isCallExpression(node) &&
					factoryOf(program, node) === "api" &&
					node !== endpoints.get(api.address)
				)
					return false;
				if (ts.isPropertyAccessExpression(node) || ts.isIdentifier(node)) {
					const symbol = resolveSymbol(checker, node);
					const target = symbol ? clients.get(symbol) : undefined;
					if (
						target &&
						target.module !== api.module &&
						!allowed.has(target.module)
					) {
						diagnostics.add(
							"TELOS_MODULE_DEPENDENCY",
							`Module "${api.module}" calls "${target.address}", but "${target.module}" is not listed in its dependsOn.`,
							node,
							`Add "${target.module}" to ${api.module}'s dependsOn array in defineModule(), or remove the cross-module call.`,
						);
						return false;
					}
				}
			},
		);
	}
}

/** Resolve only static references and literals; never execute application code. */
export function compileComposition(
	program: ts.Program,
	root: string,
	appFile: string,
	diagnostics = new Diagnostics(root),
	bootstrap = false,
	design = false,
): ApplicationManifest {
	const checker = program.getTypeChecker();
	const fail = (node: ts.Node, message: string): never => {
		const error = new Diagnostics(root);
		error.add("TELOS_COMPOSITION", message, node);
		throw new CompilationError(error.items);
	};
	const unalias = (symbol: ts.Symbol) => resolveAlias(checker, symbol);
	const symbolAt = (node: ts.Node) => resolveSymbol(checker, node);
	const dereference = (
		expression: ts.Expression,
		active = new Set<ts.Node>(),
	): ts.Expression => {
		if (active.has(expression))
			return fail(expression, "Cyclic composition reference.");
		active.add(expression);
		if (
			ts.isAsExpression(expression) ||
			ts.isSatisfiesExpression(expression) ||
			ts.isParenthesizedExpression(expression)
		)
			return dereference(expression.expression, active);
		if (
			ts.isIdentifier(expression) ||
			ts.isPropertyAccessExpression(expression)
		) {
			const symbol = symbolAt(
				ts.isShorthandPropertyAssignment(expression.parent)
					? expression.parent
					: expression,
			);
			const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
			if (
				declaration &&
				ts.isVariableDeclaration(declaration) &&
				declaration.initializer
			) {
				if (!(ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const))
					return fail(
						expression,
						"Composition references must be const declarations.",
					);
				return dereference(declaration.initializer, active);
			}
			if (declaration && ts.isExportAssignment(declaration))
				return dereference(declaration.expression, active);
			return fail(
				expression,
				"Cannot resolve composition reference to a static declaration.",
			);
		}
		return expression;
	};
	const call = (
		expression: ts.Expression,
		factory: Factory,
	): ts.CallExpression => {
		const node = dereference(expression);
		if (!ts.isCallExpression(node))
			return fail(node, `Expected a direct ${factory}(...) declaration.`);
		if (factoryOf(program, node) !== factory)
			return fail(node, `Expected Telos ${factory}(...).`);
		return node;
	};
	const object = (
		expression: ts.Expression | undefined,
		context: ts.Node,
	): Map<string, ts.Expression> => {
		if (!expression) return fail(context, "Expected an object literal.");
		const node = dereference(expression);
		if (!ts.isObjectLiteralExpression(node))
			return fail(node, "Composition must use a static object literal.");
		const entries = new Map<string, ts.Expression>();
		for (const property of node.properties) {
			if (
				!(
					ts.isPropertyAssignment(property) ||
					ts.isShorthandPropertyAssignment(property)
				) ||
				!(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
			)
				return fail(
					property,
					"Composition supports named properties only; spreads and computed keys are not supported.",
				);
			const key = property.name.text;
			if (entries.has(key))
				return fail(property, `Duplicate composition key "${key}".`);
			entries.set(
				key,
				ts.isPropertyAssignment(property)
					? property.initializer
					: property.name,
			);
		}
		return entries;
	};
	const checkFields = (
		entries: Map<string, ts.Expression>,
		allowed: readonly string[],
	): void => {
		for (const [key, expression] of entries)
			if (!allowed.includes(key))
				fail(
					expression,
					`Unknown composition field "${key}". Expected one of: ${allowed.join(", ")}.`,
				);
	};
	const array = (
		expression: ts.Expression | undefined,
		context: ts.Node,
		required = false,
	): readonly ts.Expression[] => {
		if (!expression)
			return required
				? fail(context, "Application must explicitly register modules: [...].")
				: [];
		const node = dereference(expression);
		if (!ts.isArrayLiteralExpression(node))
			return fail(node, "Composition must use a static array literal.");
		for (const element of node.elements)
			if (ts.isSpreadElement(element) || ts.isOmittedExpression(element))
				fail(element, "Composition arrays cannot contain spreads or holes.");
		return node.elements;
	};
	const nameOf = (
		expression: ts.Expression | undefined,
		context: ts.Node,
	): string => {
		if (!expression)
			return fail(context, "Declaration requires a literal name.");
		const name = literalValue(expression, "Declaration name");
		if (typeof name !== "string")
			return fail(expression, "Declaration name must be a string.");
		return name;
	};
	const fileOf = (node: ts.Node): string =>
		relative(root, node.getSourceFile().fileName).split("\\").join("/");
	const reference = (
		node: ts.CallExpression,
	): { file: string; exportName: string } => {
		const source = node.getSourceFile();
		const moduleSymbol = checker.getSymbolAtLocation(source);
		let declaration: ts.Node = node;
		while (
			ts.isParenthesizedExpression(declaration.parent) ||
			ts.isAsExpression(declaration.parent) ||
			ts.isSatisfiesExpression(declaration.parent)
		)
			declaration = declaration.parent;
		const parent = declaration.parent;
		const declaredSymbol = ts.isVariableDeclaration(parent)
			? symbolAt(parent.name)
			: undefined;
		for (const exported of moduleSymbol
			? checker.getExportsOfModule(moduleSymbol)
			: []) {
			const symbol = unalias(exported);
			if (
				(declaredSymbol && symbol === declaredSymbol) ||
				(ts.isExportAssignment(parent) && symbol.valueDeclaration === parent)
			) {
				return { file: fileOf(node), exportName: exported.name };
			}
		}
		return fail(
			node,
			"Registered endpoints and resources must be exported from their declaration module.",
		);
	};
	const source = program.getSourceFile(appFile);
	const entry = source && defaultExport(source);
	if (!entry)
		throw new Error(
			`${appFile} must default-export defineApplication({ name, modules }).`,
		);
	const application = call(entry, "defineApplication");
	const options = object(application.arguments[0], application);
	checkFields(options, ["name", "modules", "webApps", "runtimes"]);
	const app = {
		name: nameOf(options.get("name"), application),
		file: relative(root, appFile).split("\\").join("/"),
	};
	const modules: ModuleManifest[] = [];
	const moduleOf = new Map<ts.Node, string>();
	const moduleDependsOnNodes = new Map<string, readonly ts.Expression[]>();
	const apis: ApiManifest[] = [];
	const databases: DatabaseManifest[] = [];
	const ports: PortManifest[] = [];
	const repositories: NamedDeclaration[] = [];
	const readers: NamedDeclaration[] = [];
	const secrets: NamedDeclaration[] = [];
	const webApps: WebAppManifest[] = [];
	const names = new Set<string>();
	const registered = new Set<ts.Node>();
	const resourceOwners = new Map<ts.Node, ResourceOwner>();
	const dependencyRoots: DependencyRoot[] = [];
	const endpointNodes = new Map<string, ts.CallExpression>();
	const unique = (category: string, name: string, node: ts.Node): void => {
		const key = `${category}:${name}`;
		if (names.has(key)) fail(node, `Duplicate ${category} name "${name}".`);
		names.add(key);
		if (registered.has(node))
			fail(
				node,
				"Declaration is registered more than once; each declaration must have one owner.",
			);
		registered.add(node);
	};
	for (const expression of array(options.get("modules"), application, true)) {
		diagnostics.capture("TELOS_COMPOSITION", expression, () => {
			const moduleCall = call(expression, "defineModule");
			const definition = object(moduleCall.arguments[0], moduleCall);
			checkFields(definition, [
				"name",
				"endpoints",
				"dependsOn",
				"pureDomain",
				"databases",
				"ports",
				"repositories",
				"readers",
				"secrets",
			]);
			const module = nameOf(definition.get("name"), moduleCall);
			if (!/^[a-z][a-z0-9-]*$/u.test(module))
				fail(moduleCall, "Module name must be lowercase kebab-case.");
			unique("module", module, moduleCall);
			const pureDomainExpr = definition.get("pureDomain");
			const pureDomain =
				pureDomainExpr !== undefined
					? literalValue(pureDomainExpr, `Module "${module}" pureDomain`) ===
						true
					: false;
			modules.push({
				name: module,
				file: fileOf(moduleCall),
				...(pureDomain ? { pureDomain: true as const } : {}),
			});
			moduleOf.set(moduleCall, module);
			if (definition.has("dependsOn")) {
				moduleDependsOnNodes.set(
					module,
					array(definition.get("dependsOn"), moduleCall),
				);
			}
			for (const [name, endpoint] of object(
				definition.get("endpoints"),
				moduleCall,
			)) {
				diagnostics.capture("TELOS_CONTRACT", endpoint, () => {
					if (!/^[a-zA-Z_$][\w$]*$/u.test(name) || name === "__proto__")
						fail(
							endpoint,
							"Endpoint keys must be safe JavaScript identifiers.",
						);
					const endpointCall = call(endpoint, "api");
					unique("endpoint", `${module}.${name}`, endpointCall);
					dependencyRoots.push({
						node: endpointCall,
						label: `endpoint ${module}.${name}`,
					});
					endpointNodes.set(`${module}.${name}`, endpointCall);
					const contract = bootstrap
						? {
								address: `${module}.${name}`,
								module,
								name,
								mode: "query" as const,
								expose: false,
								fingerprint: "",
							}
						: (() => {
								try {
									return compileEndpoint(
										checker,
										{
											module,
											name,
											initializer: endpointCall,
											call: endpointCall,
										},
										{ design, program },
									);
								} catch (error) {
									if (design && error instanceof ContractUnknownError) {
										return {
											address: error.address,
											module,
											name,
											mode: error.mode,
											expose: error.expose,
											fingerprint: "",
											contractUnknown: true as const,
										};
									}
									diagnostics.add(
										"TELOS_CONTRACT",
										error instanceof Error ? error.message : String(error),
										endpointCall,
									);
									return undefined;
								}
							})();
					if (!contract) return;
					apis.push({ ...contract, ...reference(endpointCall) });
				});
			}
			for (const [key, factory, target] of [
				["databases", "database", databases],
				["ports", "port", ports],
				["repositories", "repository", repositories],
				["readers", "reader", readers],
				["secrets", "secret", secrets],
			] as const) {
				if (design && key !== "ports") continue;
				for (const resource of array(definition.get(key), moduleCall)) {
					diagnostics.capture("TELOS_COMPOSITION", resource, () => {
						const declaration = call(resource, factory);
						const name = nameOf(declaration.arguments[0], declaration);
						unique(factory, name, declaration);
						resourceOwners.set(declaration, {
							module,
							kind: factory,
							name,
						});
						dependencyRoots.push({
							node: declaration,
							label: `${factory} ${name}`,
						});
						const entry = { name, module, ...reference(declaration) };
						if (factory === "port") {
							const adaptersArg = declaration.arguments[1];
							let portUnimplemented = false;
							if (adaptersArg) {
								if (isApiHelper(program, adaptersArg, "unimplemented")) {
									portUnimplemented = true;
								} else {
									const resolved = dereference(adaptersArg);
									if (ts.isObjectLiteralExpression(resolved)) {
										const defaultProp = object(resolved, declaration).get(
											"default",
										);
										if (
											defaultProp &&
											isApiHelper(program, defaultProp, "unimplemented")
										) {
											portUnimplemented = true;
										}
									}
								}
							}
							if (portUnimplemented && !design) {
								fail(
									declaration,
									`Port "${name}" has an unimplemented default adapter. Provide a default adapter before building.`,
								);
							}
							ports.push({
								...entry,
								...(portUnimplemented ? { unimplemented: true as const } : {}),
							});
						} else if (factory === "database") {
							const config = declaration.arguments[1];
							const migrations =
								config &&
								literalProperty(
									dereference(config),
									"migrations",
									`Database "${name}" options`,
								);
							if (typeof migrations !== "string")
								fail(
									declaration,
									`Database "${name}" requires a literal migrations directory.`,
								);
							databases.push({
								...entry,
								migrations: relative(
									root,
									resolve(
										dirname(declaration.getSourceFile().fileName),
										migrations as string,
									),
								)
									.split("\\")
									.join("/"),
							});
						} else (target as NamedDeclaration[]).push(entry);
					});
				}
			}
		});
	}
	for (const [moduleName, deps] of moduleDependsOnNodes) {
		diagnostics.capture("TELOS_COMPOSITION", deps[0], () => {
			const resolvedDeps = new Set<string>();
			for (const depExpr of deps) {
				const target =
					moduleOf.get(call(depExpr, "defineModule")) ??
					fail(
						depExpr,
						`Module "${moduleName}" dependsOn a module not registered in defineApplication().`,
					);
				if (target === moduleName)
					fail(depExpr, `Module "${moduleName}" cannot depend on itself.`);
				resolvedDeps.add(target);
			}
			const index = modules.findIndex((m) => m.name === moduleName);
			if (index >= 0 && modules[index]) {
				modules[index] = {
					...modules[index],
					dependsOn: [...resolvedDeps].sort(),
				};
			}
		});
	}
	for (const expression of array(options.get("webApps"), application)) {
		diagnostics.capture("TELOS_COMPOSITION", expression, () => {
			const declaration = call(expression, "webApp");
			const name = nameOf(declaration.arguments[0], declaration);
			unique("webApp", name, declaration);
			const config = declaration.arguments[1];
			const api =
				config &&
				literalProperty(
					dereference(config),
					"api",
					`Web app "${name}" options`,
				);
			const directory =
				config &&
				literalProperty(
					dereference(config),
					"directory",
					`Web app "${name}" options`,
				);
			if (
				directory !== undefined &&
				(typeof directory !== "string" || !directory.trim())
			)
				fail(
					declaration,
					"Web app directory must be a nonempty literal path relative to the application root.",
				);
			webApps.push({
				name,
				...reference(declaration),
				directory:
					relative(
						root,
						typeof directory === "string"
							? resolve(root, directory)
							: dirname(declaration.getSourceFile().fileName),
					)
						.split("\\")
						.join("/") || ".",
				api: typeof api === "string" ? api : "/api",
			});
		});
	}
	if (!bootstrap && !design) {
		checkQueryEffects(program, apis, endpointNodes, diagnostics);
		checkModuleDependencies(program, modules, apis, endpointNodes, diagnostics);
		checkResourceOwnership(
			program,
			modules,
			apis,
			endpointNodes,
			resourceOwners,
			diagnostics,
		);
		checkCrossModuleTypeImports(
			program,
			root,
			{ modules, databases, repositories, readers, secrets },
			diagnostics,
		);
		checkPureDomain(
			program,
			root,
			{ modules, databases, repositories, readers, ports, secrets },
			diagnostics,
		);
		checkHandlerBoundaries(
			program,
			endpointNodes,
			dependencyRoots,
			diagnostics,
		);
		checkEndpointArchitecture(
			program,
			[...endpointNodes].map(([address, node]) => ({
				node,
				label: `API ${address}`,
			})),
			registered,
			diagnostics,
		);
		checkResourceRegistrations(
			program,
			dependencyRoots,
			registered,
			diagnostics,
		);
	} else if (!bootstrap && design) {
		checkCrossModuleTypeImports(
			program,
			root,
			{ modules, databases, repositories, readers, secrets },
			diagnostics,
		);
		checkPureDomain(
			program,
			root,
			{ modules, databases, repositories, readers, ports, secrets },
			diagnostics,
		);
	}
	const routes = new Map<string, ApiManifest>();
	for (const api of apis) {
		if (!api.expose || !api.method || !api.path) continue;
		const route = `${api.method} ${api.path}`;
		const normalized = `${api.method} ${api.path?.replace(/:[^/]+/gu, ":param")}`;
		const previous = routes.get(normalized);
		if (previous)
			diagnostics.add(
				"TELOS_ROUTE_CONFLICT",
				`Route ${route} conflicts with ${previous.method} ${previous.path} (${previous.address}); parameter names do not distinguish routes.`,
				endpointNodes.get(api.address),
				"Change the HTTP method or path so the routes are distinct.",
			);
		else routes.set(normalized, api);
	}
	// Runtimes say how modules are deployed. Unsaid, one runtime holds them all.
	const runtimes: RuntimeManifest[] = [];
	const declared = options.get("runtimes");
	if (declared) {
		diagnostics.capture("TELOS_COMPOSITION", declared, () => {
			const placed = new Map<string, string>();
			for (const [name, members] of object(declared, application)) {
				if (!/^[a-z][a-z0-9-]*$/u.test(name))
					fail(members, `Runtime name "${name}" must be lowercase kebab-case.`);
				const held: string[] = [];
				for (const member of array(members, application)) {
					const module =
						moduleOf.get(call(member, "defineModule")) ??
						fail(
							member,
							`Runtime "${name}" lists a module the application does not register in modules.`,
						);
					const other = placed.get(module);
					if (other)
						fail(
							member,
							`Module "${module}" is in runtime "${other}" and "${name}"; a module runs in one runtime.`,
						);
					placed.set(module, name);
					held.push(module);
				}
				if (held.length === 0)
					fail(members, `Runtime "${name}" holds no modules.`);
				runtimes.push({ name, modules: held.sort() });
			}
			const missing = modules
				.map((module) => module.name)
				.filter((name) => !placed.has(name));
			if (missing.length > 0)
				fail(
					declared,
					`Every module needs a runtime; none holds ${missing.join(", ")}.`,
				);
		});
	}
	if (runtimes.length === 0)
		runtimes.push({
			name: "application",
			modules: modules.map((module) => module.name).sort(),
		});
	for (const entries of [
		modules,
		apis,
		databases,
		ports,
		repositories,
		readers,
		secrets,
		webApps,
	])
		entries.sort((a, b) =>
			String("address" in a ? a.address : a.name).localeCompare(
				String("address" in b ? b.address : b.name),
			),
		);
	return {
		version: 1,
		app,
		modules,
		runtimes,
		apis,
		databases,
		ports,
		repositories,
		readers,
		secrets,
		webApps,
	};
}
