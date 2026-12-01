import {
	buildCatalog,
	buildModel,
	compileApplication,
	diffModels,
	renderModelDiffMarkdown,
} from "@telos/compiler";
import { canonicalJson } from "telos/internal/wire";
import { parseArgs } from "../args.ts";
import { comparisonRef, withGitRevision } from "../git-revision.ts";
import type { Command } from "../index.ts";
import { writeModelHtml } from "../model-html.ts";

function inventory(root: string) {
	const manifest = compileApplication(root);
	const catalog = buildCatalog(root, manifest);
	const entries = new Map<string, unknown>([
		["application", catalog.application],
		["primary runtime", catalog.layout.runtimes[0]?.name],
	]);
	for (const { endpoints: _endpoints, ...module } of catalog.modules) {
		entries.set(`module ${module.name}`, {
			...module,
			databases: [...module.databases].sort(),
			repositories: [...module.repositories].sort(),
			readers: [...module.readers].sort(),
			ports: [...module.ports].sort(),
			secrets: [...module.secrets].sort(),
			buckets: [...(module.buckets ?? [])].sort(),
			caches: [...(module.caches ?? [])].sort(),
		});
	}
	for (const api of manifest.apis) {
		entries.set(`operation ${api.address}`, {
			mode: api.mode,
			http: api.expose ? { method: api.method, path: api.path } : undefined,
			request: api.request,
			response: api.response,
			refined: api.refined,
			errors: api.errors,
			background: api.background,
			idempotency: api.idempotency,
		});
	}
	for (const database of catalog.databases)
		entries.set(`database ${database.name}`, database);
	for (const mailer of catalog.mailers ?? [])
		entries.set(`mailer ${mailer.name}`, mailer);
	for (const runtime of catalog.layout.runtimes)
		entries.set(`runtime ${runtime.name}`, {
			...runtime,
			modules: [...runtime.modules].sort(),
		});
	for (const app of catalog.webApps) entries.set(`web app ${app.name}`, app);
	return { application: catalog.application, entries };
}

const usage = [
	"Usage: telos diff --against <git-ref> [--json]",
	"       telos diff --against <git-ref> --domain [--json | --html [--out <path>]]",
].join("\n");

export const diff: Command = {
	name: "diff",
	summary: "Compare application or domain model changes against a Git revision",
	help: usage,
	async run({ root, args }) {
		const { flags, positionals } = parseArgs(args);
		const ref = comparisonRef(flags.against);
		const domain = flags.domain === "true";
		const json = flags.json === "true";
		const html = flags.html !== undefined || flags.out !== undefined;
		if (
			!ref ||
			positionals.length ||
			Object.keys(flags).some(
				(flag) => !["against", "json", "domain", "html", "out"].includes(flag),
			) ||
			(flags.domain !== undefined && !domain) ||
			(flags.json !== undefined && !json) ||
			(flags.html !== undefined && flags.html !== "true") ||
			(flags.out !== undefined && (!flags.out || flags.out === "true")) ||
			(html && (!domain || json))
		)
			throw new Error(usage);
		if (domain) {
			const current = buildModel(root);
			const baseline = withGitRevision(root, ref, buildModel);
			const changes = diffModels(baseline.value, current, ref);
			if (html) writeModelHtml(root, current, flags.out, changes);
			else if (json) console.log(JSON.stringify(changes, null, "\t"));
			else process.stdout.write(renderModelDiffMarkdown(changes));
			return;
		}
		const current = inventory(root);
		const baseline = withGitRevision(root, ref, inventory);
		const before = baseline.value.entries;
		const after = current.entries;
		const changes = [...new Set([...before.keys(), ...after.keys()])]
			.sort()
			.flatMap((item) => {
				const old = before.get(item);
				const next = after.get(item);
				if (canonicalJson(old) === canonicalJson(next)) return [];
				return [
					{
						item,
						kind: !before.has(item)
							? "added"
							: !after.has(item)
								? "removed"
								: "changed",
						before: old,
						after: next,
					},
				];
			});
		if (json) {
			console.log(
				JSON.stringify({ ref, commit: baseline.commit, changes }, null, "\t"),
			);
			return;
		}
		console.log(
			`${current.application}: comparing with ${ref} (${baseline.commit.slice(0, 12)})`,
		);
		if (!changes.length) console.log("  no changes");
		for (const change of changes) {
			const marker =
				change.kind === "added" ? "+" : change.kind === "removed" ? "-" : "~";
			console.log(`  ${marker} ${change.item}`);
			if (change.kind === "changed") {
				console.log(`      before: ${canonicalJson(change.before)}`);
				console.log(`      after:  ${canonicalJson(change.after)}`);
			}
		}
	},
};
