import { dirname, relative, resolve } from "node:path";
import { DEFAULT_MAX_ATTEMPTS, DEFAULT_RETENTION_DAYS } from "telos/events";
import { COORDINATION_DATABASE } from "telos/internal/coordination-schema";
import { validateWire } from "telos/internal/wire";
import { normalizeSchedule, type RegisteredSchedule } from "telos/schedules";
import ts from "typescript";
import { checkEndpointArchitecture } from "./architecture.ts";
import { defaultExport, literalProperty, literalValue } from "./ast.ts";
import {
	checkCrossModuleTypeImports,
	checkPureDomain,
	checkResourceOwnership,
	type ResourceOwner,
} from "./boundaries.ts";
import {
	ContractUnknownError,
	compileEndpoint,
	schemaFor,
} from "./contracts.ts";
import {
	declarationFiles,
	directDeclarations,
	discoveryDirectory,
} from "./declaration-discovery.ts";
import {
	checkResourceRegistrations,
	type DependencyRoot,
	operationRoots,
	walkValueDependencies,
} from "./dependencies.ts";
import { CompilationError, Diagnostics } from "./diagnostics.ts";
import { checkHandlerBoundaries } from "./handler-boundaries.ts";
import type {
	ApiManifest,
	ApplicationManifest,
	DatabaseManifest,
	MailerManifest,
	ModuleManifest,
	NamedDeclaration,
	PortManifest,
	RuntimeManifest,
	SubscriptionManifest,
	TopicManifest,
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
		const call = endpoints.get(api.address);
		if (!call) continue;
		walkValueDependencies(
			program,
			operationRoots(program.getTypeChecker(), call, api.address),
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

function compositionSyntax(program: ts.Program, root: string) {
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
		const label =
			factory === "api"
				? "query(), command(), or rawHttp()"
				: `${factory}(...)`;
		if (!ts.isCallExpression(node))
			return fail(node, `Expected a direct ${label} declaration.`);
		if (factoryOf(program, node) !== factory)
			return fail(node, `Expected Telos ${label}.`);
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
	): readonly ts.Expression[] => {
		if (!expression) return [];
		const node = dereference(expression);
		if (!ts.isArrayLiteralExpression(node))
			return fail(node, "Composition must use a static array literal.");
		for (const element of node.elements)
			if (ts.isSpreadElement(element) || ts.isOmittedExpression(element))
				fail(element, "Composition arrays cannot contain spreads or holes.");
		return node.elements;
	};
	const applicationModules = (
		options: Map<string, ts.Expression>,
		application: ts.CallExpression,
	) => {
		const modules = options.get("modules");
		if (modules) return array(modules);
		const runtimes = options.get("runtimes");
		if (!runtimes)
			return fail(
				application,
				"Application must register modules or declare runtimes.",
			);
		const declared = object(runtimes, application);
		if (!declared.size)
			return fail(
				runtimes,
				"Application must declare at least one runtime when modules are omitted.",
			);
		return [
			...new Set(
				[...declared.values()].flatMap((members) =>
					array(members).map((member) => call(member, "defineModule")),
				),
			),
		];
	};
	const applicationEntry = (appFile: string) => {
		const source = program.getSourceFile(appFile);
		const entry = source && defaultExport(source);
		if (!entry)
			throw new Error(
				`${appFile} must default-export defineApplication({ name, modules }).`,
			);
		const application = call(entry, "defineApplication");
		const options = object(application.arguments[0], application);
		return { application, options };
	};
	return {
		checker,
		fail,
		symbolAt,
		unalias,
		dereference,
		call,
		object,
		checkFields,
		array,
		applicationModules,
		applicationEntry,
	};
}

const discoveryFields = {
	api: "endpoints",
	schedule: "schedules",
	topic: "topics",
	subscription: "subscriptions",
	database: "databases",
	port: "ports",
	repository: "repositories",
	reader: "readers",
	secret: "secrets",
	bucket: "buckets",
	fileCollection: "fileCollections",
	auditLog: "auditLogs",
	cache: "caches",
	rateLimit: "rateLimits",
	lock: "locks",
	mailer: "mailers",
} as const;

function moduleDiscovery(
	syntax: ReturnType<typeof compositionSyntax>,
	modules: readonly ts.Expression[],
	diagnostics: Diagnostics,
) {
	const plans = new Map<ts.CallExpression, Map<string, Set<Factory>>>();
	const boundaries = new Set<string>();
	for (const expression of modules) {
		diagnostics.capture("TELOS_COMPOSITION", expression, () => {
			const module = syntax.call(expression, "defineModule");
			boundaries.add(dirname(module.getSourceFile().fileName));
			plans.set(module, new Map());
		});
	}
	for (const [module, files] of plans) {
		diagnostics.capture("TELOS_COMPOSITION", module, () => {
			const definition = syntax.object(module.arguments[0], module);
			const option = definition.get("discover");
			const discover = option
				? literalValue(syntax.dereference(option), "Module discovery")
				: true;
			if (typeof discover !== "boolean" && typeof discover !== "string")
				syntax.fail(
					option ?? module,
					"discover must be a boolean or a module-relative directory.",
				);
			const file = module.getSourceFile().fileName;
			const base =
				typeof discover === "string"
					? discoveryDirectory(file, discover)
					: dirname(file);
			const directories = new Map<string, Set<Factory>>();
			for (const [factory, key] of Object.entries(discoveryFields)) {
				const field = definition.get(key);
				const endpoint =
					key === "endpoints" && field && syntax.dereference(field);
				const path =
					endpoint && ts.isStringLiteral(endpoint)
						? discoveryDirectory(file, endpoint.text)
						: !field && discover
							? base
							: undefined;
				if (!path) continue;
				const kinds = directories.get(path) ?? new Set<Factory>();
				kinds.add(factory as Factory);
				directories.set(path, kinds);
			}
			for (const [path, kinds] of directories) {
				// An explicitly configured subdirectory also respects nested module ownership.
				let parent = path;
				while (parent !== dirname(file)) {
					if (boundaries.has(parent))
						syntax.fail(
							module,
							`Discovery directory "${path}" belongs to a nested module.`,
						);
					parent = dirname(parent);
				}
				for (const candidate of declarationFiles(path, boundaries)) {
					const existing = files.get(candidate);
					if (existing) files.set(candidate, new Set([...existing, ...kinds]));
					else files.set(candidate, kinds);
				}
			}
		});
	}
	return plans;
}

export function discoveryCandidates(
	program: ts.Program,
	root: string,
	appFile: string,
) {
	const syntax = compositionSyntax(program, root);
	const diagnostics = new Diagnostics(root);
	const candidates = new Map<string, Set<Factory>>();
	diagnostics.capture(
		"TELOS_COMPOSITION",
		program.getSourceFile(appFile),
		() => {
			const { application, options } = syntax.applicationEntry(appFile);
			const modules = syntax.applicationModules(options, application);
			for (const files of moduleDiscovery(
				syntax,
				modules,
				diagnostics,
			).values())
				for (const [file, kinds] of files)
					candidates.set(
						file,
						new Set([...(candidates.get(file) ?? []), ...kinds]),
					);
		},
	);
	return candidates;
}

/** Resolve only static references and literals; never execute application code. */
export function compileComposition(
	program: ts.Program,
	root: string,
	appFile: string,
	diagnostics = new Diagnostics(root),
	bootstrap = false,
	design = false,
	onModule?: (
		name: string,
		declaration: ts.CallExpression,
		endpoints: ts.Expression | undefined,
		discoveryBase: string | undefined,
	) => void,
): ApplicationManifest {
	const syntax = compositionSyntax(program, root);
	const {
		checker,
		fail,
		symbolAt,
		unalias,
		dereference,
		call,
		object,
		checkFields,
		array,
		applicationModules,
		applicationEntry,
	} = syntax;
	// Schedule input and overrides are static JSON, so the compiler never executes app code.
	const scheduleValue = (expression: ts.Expression): unknown => {
		const node = dereference(expression);
		if (node.kind === ts.SyntaxKind.NullKeyword) return null;
		if (
			ts.isPrefixUnaryExpression(node) &&
			node.operator === ts.SyntaxKind.MinusToken &&
			ts.isNumericLiteral(node.operand)
		)
			return -Number(node.operand.text);
		if (ts.isArrayLiteralExpression(node))
			return array(node).map(scheduleValue);
		if (ts.isObjectLiteralExpression(node))
			return Object.fromEntries(
				[...object(node, node)].map(([key, value]) => [
					key,
					scheduleValue(value),
				]),
			);
		return literalValue(node, "Schedule value");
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
	const { application, options } = applicationEntry(appFile);
	checkFields(options, [
		"name",
		"modules",
		"webApps",
		"runtimes",
		"fileCollections",
	]);
	const app = {
		name: nameOf(options.get("name"), application),
		file: relative(root, appFile).split("\\").join("/"),
	};
	const modules: ModuleManifest[] = [];
	const moduleOf = new Map<ts.Node, string>();
	const moduleDependsOnNodes = new Map<string, readonly ts.Expression[]>();
	const apis: ApiManifest[] = [];
	const schedules: RegisteredSchedule[] = [];
	const scheduleNodes: { module: string; expression: ts.Expression }[] = [];
	const databases: DatabaseManifest[] = [];
	const topics: TopicManifest[] = [];
	const subscriptions: SubscriptionManifest[] = [];
	const databaseDeclarations = new Map<
		ts.CallExpression,
		{ name: string; module: string; events: boolean }
	>();
	const topicDeclarations = new Map<ts.CallExpression, TopicManifest>();
	const eventDeclarations: {
		declaration: ts.CallExpression;
		module: string;
		name: string;
		kind: "topic" | "subscription";
	}[] = [];
	const ports: PortManifest[] = [];
	const repositories: NamedDeclaration[] = [];
	const readers: NamedDeclaration[] = [];
	const audits: NamedDeclaration[] = [];
	const auditReferences: {
		declaration: ts.CallExpression;
		database: ts.CallExpression;
		module: string;
		name: string;
	}[] = [];
	const fileCollections: NamedDeclaration[] = [];
	const buckets: NamedDeclaration[] = [];
	const caches: NamedDeclaration[] = [];
	const rateLimits: NamedDeclaration[] = [];
	const locks: NamedDeclaration[] = [];
	const mailers: MailerManifest[] = [];
	const mailerReferences: {
		module: string;
		declaration: ts.CallExpression;
		database: ts.CallExpression;
		apiKey: ts.CallExpression;
	}[] = [];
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
	const registeredModules = applicationModules(options, application);
	const discovery = moduleDiscovery(syntax, registeredModules, diagnostics);
	for (const expression of registeredModules) {
		diagnostics.capture("TELOS_COMPOSITION", expression, () => {
			const moduleCall = call(expression, "defineModule");
			const definition = object(moduleCall.arguments[0], moduleCall);
			checkFields(definition, [
				"name",
				"endpoints",
				"discover",
				"schedules",
				"dependsOn",
				"pureDomain",
				"auditLogs",
				"fileCollections",
				"databases",
				"ports",
				"repositories",
				"readers",
				"secrets",
				"buckets",
				"caches",
				"rateLimits",
				"locks",
				"topics",
				"subscriptions",
				"mailers",
			]);
			const module = nameOf(definition.get("name"), moduleCall);
			if (!/^[a-z][a-z0-9-]*$/u.test(module))
				fail(moduleCall, "Module name must be lowercase kebab-case.");
			unique("module", module, moduleCall);
			const setting = definition.get("endpoints");
			const resolved = setting && dereference(setting);
			const directory =
				resolved && ts.isStringLiteral(resolved) ? resolved : undefined;
			const opt = definition.get("discover");
			const mode = opt
				? literalValue(dereference(opt), "Module discovery")
				: true;
			const base =
				typeof mode === "string"
					? discoveryDirectory(moduleCall.getSourceFile().fileName, mode)
					: dirname(moduleCall.getSourceFile().fileName);
			onModule?.(
				module,
				moduleCall,
				directory ?? setting,
				!setting && mode ? base : undefined,
			);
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
				moduleDependsOnNodes.set(module, array(definition.get("dependsOn")));
			}
			const entries = new Map<string, ts.Expression>();
			const resources = new Map<Factory, ts.Expression[]>();
			for (const [file, kinds] of discovery.get(moduleCall) ?? []) {
				const source = program.getSourceFile(file);
				if (!source) continue;
				for (const {
					name,
					initializer: endpoint,
					factory,
				} of directDeclarations(program, source)) {
					if (!kinds.has(factory)) continue;
					for (const [other, files] of discovery)
						if (other !== moduleCall && files.get(file)?.has(factory))
							fail(
								endpoint,
								`Ambiguous owner for ${factory} "${name}". Modules sharing a directory need distinct discovery directories or explicit registration.`,
							);
					if (factory !== "api") {
						const list = resources.get(factory) ?? [];
						list.push(endpoint);
						resources.set(factory, list);
						continue;
					}
					const previous = entries.get(name);
					if (previous) {
						const location = previous
							.getSourceFile()
							.getLineAndCharacterOfPosition(previous.getStart());
						fail(
							endpoint,
							`Duplicate endpoint "${module}.${name}". First declared at ${fileOf(previous)}:${location.line + 1}.`,
						);
					}
					entries.set(name, endpoint);
				}
			}
			const members = (key: string, factory: Factory) =>
				definition.has(key)
					? array(definition.get(key))
					: (resources.get(factory) ?? []);
			for (const [name, endpoint] of directory || !setting
				? entries
				: object(setting, moduleCall)) {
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
			if (!bootstrap && !design) {
				for (const expression of members("schedules", "schedule"))
					scheduleNodes.push({ module, expression });
			}
			if (!design) {
				for (const [key, kind] of [
					["topics", "topic"],
					["subscriptions", "subscription"],
				] as const) {
					for (const resource of members(key, kind)) {
						diagnostics.capture("TELOS_COMPOSITION", resource, () => {
							const declaration = call(resource, kind);
							const name = nameOf(declaration.arguments[0], declaration);
							unique(kind, name, declaration);
							eventDeclarations.push({ declaration, module, name, kind });
						});
					}
				}
			}
			for (const [key, factory, target] of [
				["databases", "database", databases],
				["ports", "port", ports],
				["repositories", "repository", repositories],
				["readers", "reader", readers],
				["secrets", "secret", secrets],
				["buckets", "bucket", buckets],
				["fileCollections", "fileCollection", fileCollections],
				["auditLogs", "auditLog", audits],
				["caches", "cache", caches],
				["rateLimits", "rateLimit", rateLimits],
				["locks", "lock", locks],
				["mailers", "mailer", mailers],
			] as const) {
				if (key === "fileCollections" && options.has(key)) continue;
				if (design && key !== "ports") continue;
				for (const resource of members(key, factory)) {
					diagnostics.capture("TELOS_COMPOSITION", resource, () => {
						const declaration = call(resource, factory);
						const name = nameOf(declaration.arguments[0], declaration);
						if (
							(factory === "bucket" ||
								factory === "cache" ||
								factory === "rateLimit" ||
								factory === "lock" ||
								factory === "mailer") &&
							!/^[A-Z][A-Za-z0-9]*$/u.test(name)
						)
							fail(declaration, `Resource name "${name}" must be PascalCase.`);
						if (factory === "database" && name === COORDINATION_DATABASE)
							fail(
								declaration,
								`${COORDINATION_DATABASE} is reserved for coordination.`,
							);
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
							if (
								migrations !== undefined &&
								(typeof migrations !== "string" || !migrations)
							)
								fail(
									declaration,
									`Database "${name}" requires a literal migrations directory.`,
								);
							const events =
								config !== undefined &&
								literalProperty(
									dereference(config),
									"events",
									`Database "${name}" options`,
								) === true;
							databaseDeclarations.set(declaration, { name, module, events });
							databases.push({
								...entry,
								...(events ? { events: true as const } : {}),
								migrations: relative(
									root,
									resolve(
										dirname(declaration.getSourceFile().fileName),
										typeof migrations === "string"
											? migrations
											: "./migrations",
									),
								)
									.split("\\")
									.join("/"),
							});
						} else if (factory === "auditLog") {
							const config = object(declaration.arguments[1], declaration);
							checkFields(config, ["database"]);
							const ref =
								config.get("database") ??
								fail(declaration, "Audit logs require a database.");
							audits.push(entry);
							auditReferences.push({
								declaration,
								database: call(ref, "database"),
								module,
								name,
							});
						} else if (factory === "mailer") {
							const config = object(declaration.arguments[1], declaration);
							checkFields(config, ["database", "resend"]);
							const resend = object(config.get("resend"), declaration);
							checkFields(resend, ["senderEnv", "apiKey"]);
							const databaseRef =
								config.get("database") ??
								fail(declaration, "Mailer requires a database.");
							const apiKeyRef =
								resend.get("apiKey") ??
								fail(declaration, "Mailer requires a Resend secret.");
							const database = call(databaseRef, "database");
							const apiKey = call(apiKeyRef, "secret");
							const senderEnv = resend.has("senderEnv")
								? nameOf(resend.get("senderEnv"), declaration)
								: "MAIL_FROM";
							if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(senderEnv))
								fail(
									declaration,
									"Mailer senderEnv must be an environment variable name.",
								);
							mailers.push({
								...entry,
								senderEnv,
								database: nameOf(database.arguments[0], database),
								apiKey: nameOf(apiKey.arguments[0], apiKey),
							});
							mailerReferences.push({ module, declaration, database, apiKey });
						} else (target as NamedDeclaration[]).push(entry);
					});
				}
			}
		});
	}
	for (const { module, expression } of scheduleNodes) {
		diagnostics.capture("TELOS_SCHEDULE", expression, () => {
			const declaration = call(expression, "schedule");
			const name = nameOf(declaration.arguments[0], declaration);
			const id = `${module}.${name}`;
			unique("schedule", id, declaration);
			const options = object(declaration.arguments[1], declaration);
			checkFields(options, [
				"command",
				"cron",
				"everyMs",
				"every",
				"input",
				"overlap",
				"environments",
			]);
			const command = options.get("command");
			if (!command) return fail(declaration, "Schedule requires a command.");
			const target = call(command, "api");
			const contract = apis.find(
				(api) => endpointNodes.get(api.address) === target,
			);
			if (!contract?.background || contract.mode !== "command")
				return fail(
					command,
					"Schedule command must be a background command registered in the application.",
				);
			options.delete("command");
			const registered: RegisteredSchedule = {
				...normalizeSchedule(
					name,
					Object.fromEntries(
						[...options].map(([key, value]) => [key, scheduleValue(value)]),
					) as RegisteredSchedule,
				),
				id,
				operation: contract.address,
			};
			const issues = contract.request
				? validateWire(contract.request, registered.input)
				: registered.input === undefined
					? []
					: [{ path: "$", message: "This command takes no input" }];
			if (issues.length)
				return fail(
					declaration,
					`Invalid schedule input: ${issues.map((issue) => `${issue.path} ${issue.message}`).join(", ")}.`,
				);
			schedules.push(registered);
		});
	}
	const eventNumber = (
		expression: ts.Expression | undefined,
		fallback: number,
		max: number,
		label: string,
		node: ts.Node,
	) => {
		if (!expression) return fallback;
		const value = literalValue(dereference(expression), label);
		if (
			typeof value !== "number" ||
			!Number.isInteger(value) ||
			value < 1 ||
			value > max
		)
			return fail(node, `${label} must be an integer between 1 and ${max}.`);
		return value;
	};
	for (const { declaration, module, name, kind } of eventDeclarations) {
		if (kind !== "topic") continue;
		diagnostics.capture("TELOS_COMPOSITION", declaration, () => {
			const options = object(declaration.arguments[1], declaration);
			checkFields(options, ["database", "retentionDays"]);
			const db =
				options.get("database") ??
				fail(declaration, "Topic requires an owning database.");
			const database = databaseDeclarations.get(call(db, "database"));
			if (!database?.events || database.module !== module)
				return fail(
					db,
					`Topic "${name}" requires a database owned by "${module}" with events: true.`,
				);
			const type = checker.getTypeAtLocation(declaration);
			const publish =
				type.getProperty("publish") ??
				fail(declaration, "Topic has no publish method.");
			const parameter =
				checker
					.getTypeOfSymbolAtLocation(publish, declaration)
					.getCallSignatures()[0]
					?.getParameters()[0] ??
				fail(declaration, "Topic has no payload type.");
			const entry: TopicManifest = {
				name,
				module,
				...reference(declaration),
				database: database.name,
				retentionDays: eventNumber(
					options.get("retentionDays"),
					DEFAULT_RETENTION_DAYS,
					365000,
					"retentionDays",
					declaration,
				),
				payload: bootstrap
					? { kind: "json" }
					: schemaFor(
							checker,
							checker.getTypeOfSymbolAtLocation(parameter, declaration),
							`Topic "${name}" payload`,
						),
			};
			topicDeclarations.set(declaration, entry);
			resourceOwners.set(declaration, { module, kind, name });
			topics.push(entry);
		});
	}
	for (const { declaration, module, name, kind } of eventDeclarations) {
		if (kind !== "subscription") continue;
		diagnostics.capture("TELOS_COMPOSITION", declaration, () => {
			const options = object(declaration.arguments[1], declaration);
			checkFields(options, ["topic", "maxAttempts"]);
			const target =
				options.get("topic") ??
				fail(declaration, "Subscription requires a topic.");
			const topic =
				topicDeclarations.get(call(target, "topic")) ??
				fail(target, `Subscription "${name}" refers to an unregistered topic.`);
			const handler =
				declaration.arguments[2] ??
				fail(declaration, "Subscription requires a handler.");
			dependencyRoots.push({ node: handler, label: `subscription ${name}` });
			subscriptions.push({
				name,
				module,
				...reference(declaration),
				topic: topic.name,
				maxAttempts: eventNumber(
					options.get("maxAttempts"),
					DEFAULT_MAX_ATTEMPTS,
					100,
					"maxAttempts",
					declaration,
				),
			});
		});
	}
	for (const ref of auditReferences)
		diagnostics.capture("TELOS_COMPOSITION", ref.declaration, () => {
			const owner = databaseDeclarations.get(ref.database);
			if (!owner || owner.module !== ref.module)
				return fail(
					ref.declaration,
					"An audit log requires a database registered in its module.",
				);
			const index = databases.findIndex((db) => db.name === owner.name);
			const db = databases[index];
			if (!db) return fail(ref.declaration, "Missing audit database.");
			databases[index] = {
				...db,
				auditLogs: [...(db.auditLogs ?? []), ref.name].sort(),
			};
		});
	for (const { module, declaration, database, apiKey } of mailerReferences) {
		diagnostics.capture("TELOS_COMPOSITION", declaration, () => {
			if (
				resourceOwners.get(database)?.module !== module ||
				resourceOwners.get(apiKey)?.module !== module
			)
				fail(
					declaration,
					"A mailer's database and Resend secret must be registered in its module.",
				);
			const config = database.arguments[1];
			if (
				!config ||
				literalProperty(
					dereference(config),
					"outbox",
					"Mailer database options",
				) !== true
			)
				fail(declaration, "A mailer's database must declare outbox: true.");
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
	for (const expression of array(options.get("webApps"))) {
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
		for (const api of apis) {
			for (const [kind, name, declarations] of [
				["cache", api.cache?.store, caches],
				["rate limit", api.rateLimit?.limiter, rateLimits],
			] as const) {
				if (
					name &&
					!declarations.some(
						(entry) => entry.name === name && entry.module === api.module,
					)
				)
					diagnostics.add(
						"TELOS_COMPOSITION",
						`Operation ${api.address} must use a ${kind} owned by module "${api.module}". Register "${name}" there.`,
						endpointNodes.get(api.address),
					);
			}
		}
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
			{
				modules,
				databases,
				repositories,
				readers,
				secrets,
				buckets,
				caches,
				rateLimits,
				locks,
				auditLogs: audits,
				mailers,
			},
			diagnostics,
		);
		checkPureDomain(
			program,
			root,
			{
				modules,
				databases,
				repositories,
				readers,
				ports,
				secrets,
				buckets,
				caches,
				rateLimits,
				locks,
				auditLogs: audits,
				mailers,
			},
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
			{
				modules,
				databases,
				repositories,
				readers,
				secrets,
				buckets,
				caches,
				rateLimits,
				locks,
				auditLogs: audits,
				mailers,
			},
			diagnostics,
		);
		checkPureDomain(
			program,
			root,
			{
				modules,
				databases,
				repositories,
				readers,
				ports,
				secrets,
				buckets,
				caches,
				rateLimits,
				locks,
				auditLogs: audits,
				mailers,
			},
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
				for (const member of array(members)) {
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
		buckets,
		caches,
		rateLimits,
		locks,
		topics,
		subscriptions,
		audits,
		mailers,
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
		...(schedules.length
			? { schedules: schedules.sort((a, b) => a.id.localeCompare(b.id)) }
			: {}),
		runtimes,
		apis,
		databases,
		ports,
		repositories,
		readers,
		secrets,
		...(buckets.length ? { buckets } : {}),
		...(caches.length ? { caches } : {}),
		...(rateLimits.length ? { rateLimits } : {}),
		...(locks.length ? { locks } : {}),
		...(topics.length ? { topics } : {}),
		...(subscriptions.length ? { subscriptions } : {}),
		...(mailers.length ? { mailers } : {}),
		webApps,
		...(audits.length ? { auditLogs: audits } : {}),
		...(fileCollections.length ? { fileCollections } : {}),
		...(options.has("fileCollections") || fileCollections.length
			? { hasFileCollections: true as const }
			: {}),
	};
}
