import { relative } from "node:path";
import ts from "typescript";

export type CompilerDiagnostic = {
	readonly code: string;
	readonly message: string;
	readonly file?: string;
	readonly line?: number;
	readonly column?: number;
	readonly suggestion?: string;
};

export class CompilationError extends Error {
	constructor(readonly diagnostics: readonly CompilerDiagnostic[]) {
		super(
			diagnostics
				.map(
					(d) =>
						`${d.file ?? "compiler"}${d.line ? `:${d.line}:${d.column}` : ""} [${d.code}]: ${d.message}${d.suggestion ? `\n  ${d.suggestion}` : ""}`,
				)
				.join("\n"),
		);
		this.name = "CompilationError";
	}
}

/** Collect independent errors while abandoning only the invalid declaration. */
export class Diagnostics {
	readonly items: CompilerDiagnostic[] = [];
	constructor(readonly root: string) {}
	add(
		code: string,
		message: string,
		node?: ts.Node,
		suggestion?: string,
	): void {
		const source = node?.getSourceFile();
		const position =
			source && node
				? source.getLineAndCharacterOfPosition(node.getStart(source))
				: undefined;
		this.items.push({
			code,
			message,
			...(source
				? { file: relative(this.root, source.fileName).split("\\").join("/") }
				: {}),
			...(position
				? { line: position.line + 1, column: position.character + 1 }
				: {}),
			...(suggestion ? { suggestion } : {}),
		});
	}
	capture<T>(
		code: string,
		node: ts.Node | undefined,
		work: () => T,
	): T | undefined {
		try {
			return work();
		} catch (error) {
			if (error instanceof CompilationError)
				this.items.push(...error.diagnostics);
			else
				this.add(
					code,
					error instanceof Error ? error.message : String(error),
					node,
				);
			return undefined;
		}
	}
	typescript(diagnostics: readonly ts.Diagnostic[]): void {
		for (const diagnostic of diagnostics) {
			if (diagnostic.category !== ts.DiagnosticCategory.Error) continue;
			const source = diagnostic.file;
			const position =
				source && diagnostic.start !== undefined
					? source.getLineAndCharacterOfPosition(diagnostic.start)
					: undefined;
			this.items.push({
				code: `TS${diagnostic.code}`,
				message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
				...(source
					? { file: relative(this.root, source.fileName).split("\\").join("/") }
					: {}),
				...(position
					? { line: position.line + 1, column: position.character + 1 }
					: {}),
			});
		}
	}
	throwIfAny(): void {
		if (!this.items.length) return;
		const unique = new Map(
			this.items.map((item) => [JSON.stringify(item), item]),
		);
		throw new CompilationError(
			[...unique.values()].sort(
				(a, b) =>
					(a.file ?? "").localeCompare(b.file ?? "") ||
					(a.line ?? 0) - (b.line ?? 0) ||
					(a.column ?? 0) - (b.column ?? 0) ||
					a.code.localeCompare(b.code),
			),
		);
	}
}
