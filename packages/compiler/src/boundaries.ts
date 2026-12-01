import { existsSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { staticObjectEntries } from "./ast.ts";
import { operationRoots, walkValueDependencies } from "./dependencies.ts";
import type { Diagnostics } from "./diagnostics.ts";
import type {
	ApiManifest,
	ApplicationManifest,
	ModuleManifest,
} from "./model.ts";
import { factoryOf } from "./symbols.ts";

export type ResourceOwner = {
	readonly module: string;
	readonly kind:
		| "database"
		| "port"
		| "repository"
		| "reader"
		| "secret"
		| "auditLog"
		| "fileCollection"
		| "bucket"
		| "cache"
		| "rateLimit"
		| "lock"
		| "topic"
		| "mailer";
	readonly name: string;
};

export type ContractBoundaryWarning = {
	readonly address: string;
	readonly typeName: string;
	readonly definedIn: string;
	readonly ownerKind: "repository" | "reader" | "database";
	readonly message: string;
};

function posixRel(root: string, file: string): string {
	return relative(root, file).split("\\").join("/");
}

function moduleDirectories(
	root: string,
	modules: readonly ModuleManifest[],
): Map<string, string> {
	const dirs = new Map<string, string>();
	for (const mod of modules) {
		const dir = dirname(resolve(root, mod.file));
		// Only treat a module as owning a distinct subtree when it isn't the app root itself.
		if (dir !== resolve(root)) {
			dirs.set(mod.name, dir);
		}
	}
	return dirs;
}

function moduleForFile(
	file: string,
	dirs: ReadonlyMap<string, string>,
): string | undefined {
	const normalized = resolve(file);
	let bestMod: string | undefined;
	let bestLen = -1;
	for (const [mod, dir] of dirs) {
		if (
			(normalized === dir || normalized.startsWith(`${dir}${sep}`)) &&
			dir.length > bestLen
		) {
			bestMod = mod;
			bestLen = dir.length;
		}
	}
	return bestMod;
}

/**
 * For modules declaring `dependsOn`, forbid reaching registered resources
 * (`database`, `repository`, `reader`, `port`, `secret`) owned by another module.
 */
export function checkResourceOwnership(
	program: ts.Program,
	modules: readonly ModuleManifest[],
	apis: readonly ApiManifest[],
	endpoints: ReadonlyMap<string, ts.CallExpression>,
	resourceOwners: ReadonlyMap<ts.Node, ResourceOwner>,
	diagnostics: Diagnostics,
): void {
	const strictModules = new Set(
		modules.filter((m) => m.dependsOn !== undefined).map((m) => m.name),
	);
	if (strictModules.size === 0) return;

	for (const api of apis) {
		if (!strictModules.has(api.module)) continue;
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
				) {
					return false;
				}
				const owner = resourceOwners.get(node);
				if (owner && owner.module !== api.module) {
					diagnostics.add(
						"TELOS_MODULE_RESOURCE_BOUNDARY",
						`Module "${api.module}" reaches ${owner.kind} "${owner.name}" owned by module "${owner.module}".`,
						node,
						`Cross module boundaries through ~telos/clients rather than importing another module's ${owner.kind}.`,
					);
					return false;
				}
				return undefined;
			},
		);
	}
}

/**
 * For modules declaring `dependsOn`, enforce that all static imports (including
 * `import type`) targeting another module obey `dependsOn` and never reach
 * another module's private persistence/secret files.
 */
export function checkCrossModuleTypeImports(
	program: ts.Program,
	root: string,
	manifest: Pick<
		ApplicationManifest,
		| "modules"
		| "databases"
		| "repositories"
		| "readers"
		| "secrets"
		| "buckets"
		| "caches"
		| "rateLimits"
		| "locks"
		| "auditLogs"
		| "mailers"
	>,
	diagnostics: Diagnostics,
): void {
	const allowedByModule = new Map<string, ReadonlySet<string>>();
	for (const mod of manifest.modules) {
		if (mod.dependsOn !== undefined) {
			allowedByModule.set(mod.name, new Set(mod.dependsOn));
		}
	}
	if (allowedByModule.size === 0) return;

	const dirs = moduleDirectories(root, manifest.modules);
	const privateResourceFiles = new Map<
		string,
		{ readonly module: string; readonly kind: string; readonly name: string }
	>();
	for (const [kind, list] of [
		["database", manifest.databases],
		["repository", manifest.repositories],
		["reader", manifest.readers],
		["secret", manifest.secrets],
		["bucket", manifest.buckets ?? []],
		["auditLog", manifest.auditLogs ?? []],
		["mailer", manifest.mailers ?? []],
		["cache", manifest.caches ?? []],
		["rateLimit", manifest.rateLimits ?? []],
		["lock", manifest.locks ?? []],
	] as const) {
		for (const item of list) {
			if (item.module) {
				privateResourceFiles.set(resolve(root, item.file), {
					module: item.module,
					kind,
					name: item.name,
				});
			}
		}
	}

	const options = program.getCompilerOptions();
	for (const source of program.getSourceFiles()) {
		if (
			source.isDeclarationFile ||
			program.isSourceFileFromExternalLibrary(source) ||
			source.fileName.includes(`${sep}node_modules${sep}`) ||
			source.fileName.includes(`${sep}.telos${sep}`) ||
			source.fileName.endsWith(".test.ts")
		)
			continue;

		const ownerMod = moduleForFile(source.fileName, dirs);
		if (!ownerMod) continue;
		const allowed = allowedByModule.get(ownerMod);
		if (!allowed) continue;
		const moduleFile = resolve(
			root,
			manifest.modules.find((m) => m.name === ownerMod)?.file ?? "",
		);
		const isModuleDefFile = resolve(source.fileName) === moduleFile;

		for (const stmt of source.statements) {
			const specNode =
				(ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) &&
				stmt.moduleSpecifier &&
				ts.isStringLiteral(stmt.moduleSpecifier)
					? stmt.moduleSpecifier
					: undefined;
			if (!specNode || specNode.text.startsWith("~telos/")) continue;
			const resolved = ts.resolveModuleName(
				specNode.text,
				source.fileName,
				options,
				ts.sys,
			).resolvedModule;
			if (!resolved || resolved.isExternalLibraryImport) continue;
			const targetFile = resolve(resolved.resolvedFileName);
			const targetMod = moduleForFile(targetFile, dirs);
			if (!targetMod || targetMod === ownerMod) continue;

			// defineModule({ dependsOn: [otherMod] }) legitimately imports otherMod's *.module.ts.
			const targetModuleFile = resolve(
				root,
				manifest.modules.find((m) => m.name === targetMod)?.file ?? "",
			);
			if (isModuleDefFile && targetFile === targetModuleFile) continue;

			if (!allowed.has(targetMod)) {
				diagnostics.add(
					"TELOS_MODULE_TYPE_DEPENDENCY",
					`Module "${ownerMod}" imports "${specNode.text}" from module "${targetMod}", which is not in its dependsOn.`,
					specNode,
					`Add "${targetMod}" to ${ownerMod}'s dependsOn array, or move shared pure types out of "${targetMod}".`,
				);
				continue;
			}
			const privateRes = privateResourceFiles.get(targetFile);
			if (privateRes && privateRes.module !== ownerMod) {
				diagnostics.add(
					"TELOS_MODULE_RESOURCE_BOUNDARY",
					`Module "${ownerMod}" imports private ${privateRes.kind} "${privateRes.name}" (${posixRel(root, targetFile)}) owned by module "${privateRes.module}".`,
					specNode,
					`Move shared types to a domain file or interact with "${privateRes.module}" through ~telos/clients.`,
				);
			}
		}
	}
}

const IMPURE_DOMAIN_PACKAGES = new Set([
	"drizzle-orm",
	"telos/database",
	"telos/repository",
	"telos/reader",
	"telos/port",
	"telos/secret",
	"telos/clock",
	"telos/request",
	"telos/jobs",
	"telos/events",
	"telos/bucket",
	"telos/cache",
	"telos/coordination",
	"telos/email",
]);

function isImpurePackage(specifier: string): boolean {
	if (specifier.startsWith("~telos/")) return true;
	if (IMPURE_DOMAIN_PACKAGES.has(specifier)) return true;
	return specifier.startsWith("drizzle-orm/");
}

function collectFilesInDirectory(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	const walk = (current: string): void => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const full = join(current, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (
				entry.isFile() &&
				entry.name.endsWith(".ts") &&
				!entry.name.endsWith(".test.ts") &&
				!entry.name.endsWith(".d.ts")
			) {
				out.push(full);
			}
		}
	};
	walk(dir);
	return out.sort();
}

/**
 * Opt-in per-module pure `domain/` enforcement (`defineModule({ pureDomain: true, ... })`).
 * Rejects value or type imports of Drizzle, I/O packages, `~telos/clients`, or
 * registered database/repository/reader/port/secret files inside `<module>/domain/`.
 */
export function checkPureDomain(
	program: ts.Program,
	root: string,
	manifest: Pick<
		ApplicationManifest,
		| "modules"
		| "databases"
		| "repositories"
		| "readers"
		| "ports"
		| "secrets"
		| "buckets"
		| "caches"
		| "rateLimits"
		| "locks"
		| "auditLogs"
		| "mailers"
	>,
	diagnostics: Diagnostics,
): void {
	const pureModules = manifest.modules.filter((m) => m.pureDomain === true);
	if (pureModules.length === 0) return;

	const dirs = moduleDirectories(root, manifest.modules);
	const impureFiles = new Set<string>();
	for (const list of [
		manifest.databases,
		manifest.repositories,
		manifest.readers,
		manifest.ports,
		manifest.secrets,
		manifest.buckets ?? [],
		manifest.caches ?? [],
		manifest.rateLimits ?? [],
		manifest.locks ?? [],
		manifest.auditLogs ?? [],
		manifest.mailers ?? [],
	]) {
		for (const item of list) impureFiles.add(resolve(root, item.file));
	}
	const options = program.getCompilerOptions();

	for (const mod of pureModules) {
		const modDir = dirs.get(mod.name);
		if (!modDir) continue;
		const domainDir = join(modDir, "domain");
		for (const file of collectFilesInDirectory(domainDir)) {
			const source = program.getSourceFile(file);
			if (!source) continue;
			for (const stmt of source.statements) {
				const specNode =
					(ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) &&
					stmt.moduleSpecifier &&
					ts.isStringLiteral(stmt.moduleSpecifier)
						? stmt.moduleSpecifier
						: undefined;
				if (!specNode) continue;
				if (isImpurePackage(specNode.text)) {
					diagnostics.add(
						"TELOS_PURE_DOMAIN",
						`Pure domain file "${posixRel(root, file)}" in module "${mod.name}" cannot import "${specNode.text}".`,
						specNode,
						"Keep domain/ pure (only TypeScript types, invariants, and telos/support).",
					);
					continue;
				}
				const resolved = ts.resolveModuleName(
					specNode.text,
					file,
					options,
					ts.sys,
				).resolvedModule;
				if (!resolved || resolved.isExternalLibraryImport) continue;
				const target = resolve(resolved.resolvedFileName);
				if (impureFiles.has(target)) {
					diagnostics.add(
						"TELOS_PURE_DOMAIN",
						`Pure domain file "${posixRel(root, file)}" in module "${mod.name}" cannot import infrastructure file "${posixRel(root, target)}".`,
						specNode,
						"Move shared domain types into domain/ instead of importing from resource declarations.",
					);
				}
			}
		}
	}
}

/**
 * Inspect public endpoint & port contract types to warn when a contract type
 * is declared inside a registered repository, reader, or database file
 * (such as `recordSalesSnapshot` importing `SalesSnapshot` from a repository).
 */
export function checkContractBoundaries(
	program: ts.Program,
	root: string,
	manifest: ApplicationManifest,
	endpointCalls: ReadonlyMap<string, ts.CallExpression>,
	portCalls: ReadonlyMap<string, ts.CallExpression>,
): readonly ContractBoundaryWarning[] {
	const checker = program.getTypeChecker();
	const persistenceFiles = new Map<
		string,
		"repository" | "reader" | "database"
	>();
	for (const repo of manifest.repositories)
		persistenceFiles.set(resolve(root, repo.file), "repository");
	for (const reader of manifest.readers)
		persistenceFiles.set(resolve(root, reader.file), "reader");
	for (const db of manifest.databases)
		persistenceFiles.set(resolve(root, db.file), "database");

	if (persistenceFiles.size === 0) return [];

	const warnings: ContractBoundaryWarning[] = [];
	const seenWarnings = new Set<string>();

	const inspectType = (address: string, seed: ts.Type): void => {
		const seenTypes = new Set<ts.Type>();
		const visit = (type: ts.Type): void => {
			if (seenTypes.has(type)) return;
			seenTypes.add(type);
			const symbols = [type.aliasSymbol, type.getSymbol()].filter(
				(s): s is ts.Symbol => Boolean(s),
			);
			for (const sym of symbols) {
				for (const decl of sym.declarations ?? []) {
					const file = resolve(decl.getSourceFile().fileName);
					const ownerKind = persistenceFiles.get(file);
					if (
						ownerKind &&
						(ts.isInterfaceDeclaration(decl) ||
							ts.isTypeAliasDeclaration(decl) ||
							ts.isEnumDeclaration(decl))
					) {
						const rel = posixRel(root, file);
						const key = `${address}|${decl.name.text}|${rel}`;
						if (!seenWarnings.has(key)) {
							seenWarnings.add(key);
							warnings.push({
								address,
								typeName: decl.name.text,
								definedIn: rel,
								ownerKind,
								message: `Public contract "${address}" exposes type "${decl.name.text}" declared inside ${ownerKind} file "${rel}". Move "${decl.name.text}" to a domain module so the contract is independent of persistence.`,
							});
						}
					}
				}
			}
			if (type.isUnionOrIntersection()) {
				for (const part of type.types) visit(part);
				return;
			}
			if (type.aliasTypeArguments) {
				for (const arg of type.aliasTypeArguments) visit(arg);
			}
			if (type.flags & ts.TypeFlags.Object) {
				const obj = type as ts.ObjectType;
				if (obj.objectFlags & ts.ObjectFlags.Reference) {
					for (const arg of checker.getTypeArguments(type as ts.TypeReference))
						visit(arg);
				}
				for (const prop of type.getProperties()) {
					const decl = prop.valueDeclaration ?? prop.declarations?.[0];
					if (decl?.getSourceFile().isDeclarationFile) continue;
					visit(
						decl
							? checker.getTypeOfSymbolAtLocation(prop, decl)
							: checker.getTypeOfSymbol(prop),
					);
				}
			}
		};
		visit(seed);
	};

	const standardTypesOf = (type: ts.Type) => {
		const std = type.getProperty("~standard");
		if (!std) return undefined;
		const stdType = checker.getTypeOfSymbol(std);
		const typesSym = stdType.getProperty("types");
		if (!typesSym) return undefined;
		const raw = checker.getTypeOfSymbol(typesSym);
		const present = raw.isUnion()
			? raw.types.find((t) => !(t.flags & ts.TypeFlags.Undefined))
			: raw;
		if (!present) return undefined;
		const input = present.getProperty("input");
		const output = present.getProperty("output");
		return {
			...(input ? { input: checker.getTypeOfSymbol(input) } : {}),
			...(output ? { output: checker.getTypeOfSymbol(output) } : {}),
		};
	};

	for (const api of manifest.apis) {
		const call = endpointCalls.get(api.address);
		if (!call || !call.arguments[0]) continue;
		let entries: Map<string, ts.Expression> | undefined;
		try {
			if (call.arguments.length === 2)
				entries = staticObjectEntries(
					checker,
					call.arguments[0],
					`API ${api.address} options`,
				);
		} catch {
			entries = undefined;
		}
		const inputExpr = entries?.get("input");
		if (inputExpr) {
			const std = standardTypesOf(checker.getTypeAtLocation(inputExpr));
			if (std?.input) inspectType(api.address, std.input);
		}
		const outputExpr = entries?.get("output");
		if (outputExpr) {
			const std = standardTypesOf(checker.getTypeAtLocation(outputExpr));
			if (std?.output) inspectType(api.address, std.output);
		} else {
			const handler = call.arguments.at(-1);
			if (!handler) continue;
			const sig = checker.getSignaturesOfType(
				checker.getTypeAtLocation(handler),
				ts.SignatureKind.Call,
			)[0];
			if (sig) {
				const ret = checker.getReturnTypeOfSignature(sig);
				inspectType(api.address, checker.getAwaitedType(ret) ?? ret);
			}
		}
	}

	for (const port of manifest.ports) {
		const call = portCalls.get(port.name);
		if (call?.typeArguments?.[0]) {
			inspectType(
				`port:${port.name}`,
				checker.getTypeFromTypeNode(call.typeArguments[0]),
			);
		}
	}

	return warnings.sort(
		(a, b) =>
			a.address.localeCompare(b.address) ||
			a.typeName.localeCompare(b.typeName),
	);
}
