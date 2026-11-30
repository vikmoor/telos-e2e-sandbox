import { dirname, join, resolve, sep } from "node:path";
import ts from "typescript";

export type SourceCache = Map<
	string,
	{ contents: string; source: ts.SourceFile }
>;

/** Overlay generated modules so cold and warm compiles see the same source. */
export function createApplicationProgram(
	root: string,
	roots: readonly string[],
	options: ts.CompilerOptions,
	generated: Record<string, string> = {},
	cache: SourceCache = new Map(),
): ts.Program {
	const directory = join(root, ".telos", "gen", "~telos");
	const virtual = new Map<string, string>();
	for (const name of ["clients", "browser", "server", "http", "openapi"])
		virtual.set(join(directory, `${name}.ts`), "export {};\n");
	for (const [file, contents] of Object.entries(generated))
		virtual.set(resolve(file), contents);
	const directories = new Set<string>();
	for (const file of virtual.keys()) {
		let parent = dirname(file);
		while (parent !== dirname(parent)) {
			directories.add(parent);
			parent = dirname(parent);
		}
	}
	const host = ts.createCompilerHost(options);
	const readFile = host.readFile.bind(host);
	const fileExists = host.fileExists.bind(host);
	const directoryExists = host.directoryExists?.bind(host);
	host.readFile = (file) => virtual.get(resolve(file)) ?? readFile(file);
	host.fileExists = (file) => virtual.has(resolve(file)) || fileExists(file);
	host.directoryExists = (path) =>
		directories.has(resolve(path)) || (directoryExists?.(path) ?? false);
	host.getSourceFile = (file, languageVersion) => {
		const contents = host.readFile(file);
		if (contents === undefined) return undefined;
		const previous = cache.get(file);
		if (previous?.contents === contents) return previous.source;
		const source = ts.createSourceFile(file, contents, languageVersion, true);
		cache.set(file, { contents, source });
		return source;
	};
	host.resolveModuleNames = (names, containingFile) =>
		names.map((name) => {
			if (name.startsWith("~telos/")) {
				const file = join(directory, `${name.slice("~telos/".length)}.ts`);
				if (virtual.has(file))
					return {
						resolvedFileName: file,
						extension: ts.Extension.Ts,
						isExternalLibraryImport: false,
					};
			}
			return ts.resolveModuleName(name, containingFile, options, host)
				.resolvedModule;
		});
	return ts.createProgram([...roots], options, host);
}

export function applicationSources(
	program: ts.Program,
): readonly ts.SourceFile[] {
	return program
		.getSourceFiles()
		.filter(
			(source) =>
				!source.isDeclarationFile &&
				!program.isSourceFileFromExternalLibrary(source) &&
				!source.fileName.includes(`${sep}node_modules${sep}`),
		);
}
