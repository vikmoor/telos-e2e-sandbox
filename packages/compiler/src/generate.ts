import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { compileApplication, generatedDirectory } from "./compile.ts";
import type { ApplicationManifest } from "./model.ts";
import { generatedModules } from "./render.ts";

export {
	renderBrowser,
	renderClients,
	renderHttp,
	renderOpenApi,
	renderRuntimeEntry,
	renderServer,
} from "./render.ts";

function writeIfChanged(path: string, content: string): boolean {
	if (existsSync(path) && readFileSync(path, "utf8") === content) return false;
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, content);
	return true;
}

export type GenerateResult = {
	readonly manifest: ApplicationManifest;
	readonly directory: string;
	readonly written: readonly string[];
};

/** Compile the application and write the generated `~telos` modules. */
export function generate(root: string): GenerateResult {
	const manifest = compileApplication(root);
	const directory = generatedDirectory(root);
	const outputs = {
		...generatedModules(root, manifest),
		[join(directory, "manifest.json")]:
			`${JSON.stringify(manifest, null, "\t")}\n`,
	};
	// A runtime the application no longer names leaves no entry behind for a build to pick up.
	const runtimes = join(directory, "runtimes");
	if (existsSync(runtimes))
		for (const file of readdirSync(runtimes))
			if (!(join(runtimes, file) in outputs))
				rmSync(join(runtimes, file), { recursive: true, force: true });
	const written = Object.entries(outputs)
		.filter(([path, content]) => writeIfChanged(path, content))
		.map(([path]) => path);
	return { manifest, directory, written };
}

export function readManifest(root: string): ApplicationManifest {
	const path = join(generatedDirectory(root), "manifest.json");
	if (!existsSync(path)) {
		throw new Error(
			`No generated manifest at ${path}. Run \`telos gen\` first.`,
		);
	}
	return JSON.parse(readFileSync(path, "utf8")) as ApplicationManifest;
}
