import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import {
	type ApplicationModel,
	type ModelDiff,
	renderModelHtml,
} from "@telos/compiler";

export function writeModelHtml(
	root: string,
	model: ApplicationModel,
	out: string | undefined,
	diff?: ModelDiff,
): void {
	const html = renderModelHtml(model, {
		standalone: true,
		...(diff ? { diff } : {}),
	});
	if (!out) {
		process.stdout.write(html);
		return;
	}
	const path = resolve(root, out);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, html);
	console.log(`wrote ${relative(root, path)}`);
}
