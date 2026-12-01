import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import { compileComposition, discoveryCandidates } from "./composition.ts";
import { directDeclarations } from "./declaration-discovery.ts";
import { Diagnostics } from "./diagnostics.ts";
import { discoverFiles } from "./discover.ts";
import type { ApplicationManifest } from "./model.ts";
import {
	applicationSources,
	createApplicationProgram,
	type SourceCache,
} from "./program.ts";
import { generatedModules } from "./render.ts";

export function loadCompilerOptions(root: string): ts.CompilerOptions {
	const configPath = ts.findConfigFile(
		root,
		ts.sys.fileExists,
		"tsconfig.json",
	);
	if (!configPath) {
		return {
			strict: true,
			module: ts.ModuleKind.ESNext,
			moduleResolution: ts.ModuleResolutionKind.Bundler,
			noEmit: true,
			target: ts.ScriptTarget.ES2022,
		};
	}
	const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile);
	if (error) {
		const diagnostics = new Diagnostics(root);
		diagnostics.typescript([error]);
		diagnostics.throwIfAny();
	}
	const parsed = ts.parseJsonConfigFileContent(
		config,
		ts.sys,
		dirname(configPath),
	);
	const diagnostics = new Diagnostics(root);
	diagnostics.typescript(parsed.errors);
	diagnostics.throwIfAny();
	return { ...parsed.options, noEmit: true };
}

/** Directory aliases from the app tsconfig `paths` (entries of the form `~name/*`). */
export function pathAliases(
	root: string,
): readonly { readonly prefix: string; readonly directory: string }[] {
	const options = loadCompilerOptions(root);
	const base = options.baseUrl ?? root;
	return Object.entries(options.paths ?? {}).flatMap(([pattern, targets]) => {
		const target = targets[0];
		if (!pattern.endsWith("/*") || !target?.endsWith("/*")) return [];
		return [
			{
				prefix: pattern.slice(0, -1),
				directory: resolve(base, target.slice(0, -1)),
			},
		];
	});
}

/** Resolve registered module directories before constructing the typed client and design programs. */
export function initialApplicationProgram(
	root: string,
	app: string,
	options: ts.CompilerOptions,
	cache: SourceCache = new Map(),
) {
	const initial = createApplicationProgram(root, [app], options, {}, cache);
	const candidates = discoveryCandidates(initial, root, app);
	if (!candidates.size)
		return { program: initial, roots: [app], designRoots: [app] };
	const program = createApplicationProgram(
		root,
		[app, ...candidates.keys()],
		options,
		{},
		cache,
	);
	const roots = [app];
	const designRoots = [app];
	for (const [file, kinds] of candidates) {
		const source = program.getSourceFile(file);
		if (!source) continue;
		const found = [...directDeclarations(program, source)].filter(
			(declaration) => kinds.has(declaration.factory),
		);
		if (found.length) roots.push(file);
		if (found.some(({ factory }) => factory === "api" || factory === "port"))
			designRoots.push(file);
	}
	return { program, roots, designRoots };
}

/** Compile explicit application composition without evaluating application modules. */
export function compileApplication(root: string): ApplicationManifest {
	root = resolve(root);
	const files = discoverFiles(root);
	const options = loadCompilerOptions(root);

	const diagnostics = new Diagnostics(root);
	const sourceCache: SourceCache = new Map();
	const { program: initial, roots } = initialApplicationProgram(
		root,
		files.app,
		options,
		sourceCache,
	);
	diagnostics.typescript(initial.getOptionsDiagnostics());
	diagnostics.typescript(initial.getGlobalDiagnostics());
	diagnostics.throwIfAny();
	// Resolve membership before extracting types, then supply typed clients in memory.
	const bootstrapDiagnostics = new Diagnostics(root);
	const bootstrap = bootstrapDiagnostics.capture(
		"TELOS_COMPOSITION",
		initial.getSourceFile(files.app),
		() =>
			compileComposition(initial, root, files.app, bootstrapDiagnostics, true),
	);
	if (!bootstrap) {
		diagnostics.items.push(...bootstrapDiagnostics.items);
		diagnostics.throwIfAny();
		throw new Error("Could not resolve application.");
	}
	const program = createApplicationProgram(
		root,
		roots,
		options,
		generatedModules(root, bootstrap),
		sourceCache,
	);
	for (const source of applicationSources(program))
		diagnostics.typescript(program.getSyntacticDiagnostics(source));
	diagnostics.throwIfAny();
	const manifest = diagnostics.capture(
		"TELOS_COMPOSITION",
		program.getSourceFile(files.app),
		() => compileComposition(program, root, files.app, diagnostics),
	);
	// Check against current output, never stale files from an earlier generation.
	const checked = manifest
		? createApplicationProgram(
				root,
				roots,
				options,
				generatedModules(root, manifest),
				sourceCache,
			)
		: program;
	for (const source of applicationSources(checked))
		diagnostics.typescript(checked.getSemanticDiagnostics(source));
	diagnostics.throwIfAny();
	if (!manifest) throw new Error("Could not compile application.");
	return manifest;
}

export function generatedDirectory(root: string): string {
	return join(root, ".telos", "gen");
}
