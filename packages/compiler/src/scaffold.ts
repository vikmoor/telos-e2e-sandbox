import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { initialApplicationProgram, loadCompilerOptions } from "./compile.ts";
import { compileComposition } from "./composition.ts";
import { discoveryDirectory } from "./declaration-discovery.ts";
import { Diagnostics } from "./diagnostics.ts";
import { discoverFiles } from "./discover.ts";

export function planOperationScaffold(
	root: string,
	mode: "query" | "command",
	address: string,
) {
	const [module, name, ...extra] = address.split(".");
	if (
		!module ||
		!/^[a-z][a-z0-9-]*$/u.test(module) ||
		!name ||
		!/^[A-Za-z_$][\w$]*$/u.test(name) ||
		name === "__proto__" ||
		extra.length
	)
		throw new Error('Expected an operation address like "shop.placeOrder".');

	root = resolve(root);
	const { app } = discoverFiles(root);
	const compilerOptions = loadCompilerOptions(root);
	const { program } = initialApplicationProgram(root, app, compilerOptions);
	const diagnostics = new Diagnostics(root);
	const targets: {
		declaration: ts.CallExpression;
		endpoints: ts.Expression | undefined;
		discoveryBase: string | undefined;
	}[] = [];
	const manifest = compileComposition(
		program,
		root,
		app,
		diagnostics,
		true,
		false,
		(candidate, declaration, endpoints, discoveryBase) => {
			if (candidate === module)
				targets.push({ declaration, endpoints, discoveryBase });
		},
	);
	diagnostics.throwIfAny();
	const target = targets[0];
	if (!target)
		throw new Error(`Module "${module}" is not registered in telos.app.ts.`);
	if (manifest.apis.some((api) => api.address === address))
		throw new Error(`Operation "${address}" is already registered.`);

	const source = target.declaration.getSourceFile();
	const file = source.fileName;
	const fromRoot = relative(root, file);
	if (
		fromRoot === ".." ||
		fromRoot.startsWith(`..${sep}`) ||
		isAbsolute(fromRoot)
	)
		throw new Error(
			`Module "${module}" must be declared inside the application to scaffold an operation.`,
		);

	const feature = `./features/${name}/${name}.api.ts`;
	const setting = target.endpoints;
	const directory =
		setting && ts.isStringLiteral(setting)
			? discoveryDirectory(file, setting.text)
			: undefined;
	const discover = directory ?? target.discoveryBase;
	const operationFile = directory
		? join(directory, name, `${name}.api.ts`)
		: join(target.discoveryBase ?? dirname(file), feature);
	if (discover) {
		const ownerDirectory = dirname(file);
		for (const other of manifest.modules) {
			const nested = dirname(resolve(root, other.file));
			if (
				nested.startsWith(ownerDirectory + sep) &&
				operationFile.startsWith(nested + sep)
			)
				throw new Error(
					`Cannot scaffold "${address}" inside nested module "${other.name}".`,
				);
		}
	}
	const testFile = join(dirname(operationFile), `${name}.test.ts`);
	const bindingName = (text: string) =>
		ts
			.createScanner(
				ts.ScriptTarget.Latest,
				false,
				ts.LanguageVariant.Standard,
				text,
			)
			.scan() === ts.SyntaxKind.Identifier &&
		!["await", "eval", "arguments"].includes(text);
	const original = source.text;
	const editInline = () => {
		const identifiers = new Set<string>();
		const collect = (node: ts.Node): void => {
			if (ts.isIdentifier(node)) identifiers.add(node.text);
			ts.forEachChild(node, collect);
		};
		collect(source);
		let binding =
			bindingName(name) && !identifiers.has(name) ? name : `telos_${name}`;
		while (identifiers.has(binding)) binding = `${binding}_`;
		const importLine = `import { ${name}${binding === name ? "" : ` as ${binding}`} } from "${feature}";`;
		const entry = binding === name ? name : `${name}: ${binding}`;

		const endpoints = setting;
		const options = target.declaration.arguments[0];
		if (
			!endpoints ||
			!ts.isObjectLiteralExpression(endpoints) ||
			!options ||
			!ts.isObjectLiteralExpression(options) ||
			endpoints.parent.parent !== options
		) {
			throw new Error(
				`Module "${module}" in ${fromRoot} uses indirect composition. Create ${relative(root, operationFile)}, then add this import and entry to an inline endpoints object in ${fromRoot}:\n${importLine}\nendpoints entry: ${entry}`,
			);
		}

		const newline = original.includes("\r\n") ? "\r\n" : "\n";
		const open = endpoints.getStart(source) + 1;
		const first = endpoints.properties[0];
		const leading = original.slice(
			open,
			first?.getStart(source) ?? endpoints.getEnd() - 1,
		);
		const indent = leading.match(/\r?\n([\t ]*)$/u)?.[1];
		const insert =
			indent !== undefined && first
				? `${newline}${indent}${entry},`
				: first
					? ` ${entry},${leading.length ? "" : " "}`
					: ` ${entry}${leading.length ? "" : " "}`;
		const imports = source.statements.filter(ts.isImportDeclaration);
		const nextImport = imports.find(
			({ moduleSpecifier }) =>
				ts.isStringLiteral(moduleSpecifier) &&
				moduleSpecifier.text.startsWith(".") &&
				moduleSpecifier.text.localeCompare(feature) > 0,
		);
		const lastImport = imports.at(-1);
		const importAt = nextImport
			? (ts.getLeadingCommentRanges(original, nextImport.getFullStart())?.[0]
					?.pos ?? nextImport.getStart(source))
			: lastImport
				? (ts.getTrailingCommentRanges(original, lastImport.getEnd())?.at(-1)
						?.end ?? lastImport.getEnd())
				: source.end;
		const updated = original.slice(0, open) + insert + original.slice(open);
		const offset = importAt > open ? insert.length : 0;
		const at = importAt + offset;
		const importText =
			nextImport || (at === updated.length && updated.endsWith("\n"))
				? `${importLine}${newline}`
				: `${newline}${importLine}${at === updated.length ? newline : ""}`;
		return updated.slice(0, at) + importText + updated.slice(at);
	};
	const moduleClient = module.replaceAll("-", "_");
	if (discover && !bindingName(name))
		throw new Error(
			"Discovered operation names must be valid const binding names.",
		);
	const apiFactory = name === mode ? "defineOperation" : mode;
	const exportName = bindingName(name) ? name : "operation";
	return {
		module: {
			path: file,
			original,
			content: discover ? original : editInline(),
		},
		operation: {
			path: operationFile,
			content: `import { ${apiFactory === mode ? mode : `${mode} as ${apiFactory}`} } from "telos/api";

${exportName === name ? "export " : ""}const ${exportName} = ${apiFactory}(async () => {
	// Replace this starter response with the feature's behavior.
	return { ok: true };
});
${exportName === name ? "" : `\nexport { ${exportName} as ${name} };\n`}`,
		},
		test: {
			path: testFile,
			content: `import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { ${moduleClient === "client" ? "client" : `${moduleClient} as client`} } from "~telos/clients";

useTestApp();

it("${address}", async () => {
	expect(await client.${name}()).toEqual({ ok: true });
});
`,
		},
	};
}
