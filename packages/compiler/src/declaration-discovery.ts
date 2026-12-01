import { readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { unwrap } from "./ast.ts";
import { factoryOf } from "./symbols.ts";

export function discoveryDirectory(moduleFile: string, setting: string) {
	const base = dirname(moduleFile);
	const directory = resolve(base, setting);
	const inside = (parent: string, child: string) => {
		const path = relative(parent, child);
		return (
			path && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path)
		);
	};
	if (
		isAbsolute(setting) ||
		!inside(base, directory) ||
		!statSync(directory, { throwIfNoEntry: false })?.isDirectory() ||
		!inside(realpathSync(base), realpathSync(directory))
	)
		throw new Error(
			`Discovery directory "${setting}" must be an existing subdirectory of the module.`,
		);
	return directory;
}

export function declarationFiles(
	directory: string,
	boundaries: ReadonlySet<string>,
): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const file = join(directory, entry.name);
		if (
			entry.isDirectory() &&
			!boundaries.has(file) &&
			!["node_modules", ".git", ".telos", "__tests__"].includes(entry.name)
		)
			files.push(...declarationFiles(file, boundaries));
		else if (
			entry.isFile() &&
			entry.name.endsWith(".ts") &&
			!/\.(?:d|test|spec)\.ts$/u.test(entry.name)
		)
			files.push(file);
	}
	return files.sort();
}

export function* directDeclarations(
	program: ts.Program,
	source: ts.SourceFile,
) {
	for (const statement of source.statements) {
		if (
			!ts.isVariableStatement(statement) ||
			!(statement.declarationList.flags & ts.NodeFlags.Const) ||
			!statement.modifiers?.some(
				(modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
			)
		)
			continue;
		for (const declaration of statement.declarationList.declarations) {
			const initializer =
				declaration.initializer && unwrap(declaration.initializer);
			if (
				ts.isIdentifier(declaration.name) &&
				initializer &&
				ts.isCallExpression(initializer)
			) {
				const factory = factoryOf(program, initializer);
				if (factory)
					yield { name: declaration.name.text, initializer, factory };
			}
		}
	}
}
