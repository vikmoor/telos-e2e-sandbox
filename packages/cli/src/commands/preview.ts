import { generate } from "@telos/compiler";
import {
	listPreviews,
	loadConfig,
	loadHost,
	type PreviewStatus,
	reapPreviews,
	removalRoute,
} from "@telos/control-plane";
import { removePreviewAdvice } from "telos/platform";
import { parseArgs } from "../args.ts";
import { runnerSnapshot } from "../console-runner.ts";
import type { Command } from "../index.ts";

const USAGE =
	"Usage: telos preview <create <name> --from <environment> [--ttl 30d] | list [--json] | reap [--dry-run]>";

function renderPreview(status: PreviewStatus): string[] {
	const { receipt, preview, expired } = status;
	const urls = [
		...(receipt?.webApps ?? []).flatMap((app) => (app.url ? [app.url] : [])),
		...(receipt?.runtimes ?? []).flatMap((runtime) =>
			runtime.url ? [runtime.url] : [],
		),
	];
	return [
		`${preview.name}  from ${preview.environment}  ${receipt ? `deployed ${receipt.deployedAt}` : "not deployed yet"}  ${expired ? "expired" : "expires"} ${preview.expiresAt}`,
		...urls.map((url) => `  ${url}`),
		...(preview.cleanup
			? [
					`  cleanup failed ${preview.cleanup.attempts} time(s), last ${preview.cleanup.failedAt}: ${preview.cleanup.error}`,
				]
			: []),
	];
}

/** The first URL a person would open: the web app's, else the runtime's. */
export function previewUrl(status: PreviewStatus): string | undefined {
	return (
		status.receipt?.webApps.find((app) => app.url)?.url ??
		status.receipt?.runtimes.find((runtime) => runtime.url)?.url
	);
}

export const preview: Command = {
	name: "preview",
	summary:
		"Previews: create <name> --from <environment> | list [--json] | reap [--dry-run]",
	async run({ root, args }) {
		const { flags, positionals } = parseArgs(args);
		const [subcommand, target] = positionals;
		const application = generate(root).manifest.app.name;
		if (subcommand === "setup")
			throw new Error(
				"Connect GitHub and enable PR previews in Telos Console.",
			);
		if (
			subcommand !== "list" &&
			!runnerSnapshot() &&
			(await loadHost(root)).name !== "local"
		)
			throw new Error("Hosted previews are managed in Telos Console.");
		if (subcommand === "create") {
			if (!target || !flags.from) throw new Error(USAGE);
			const { deploy } = await import("./deploy.ts");
			await deploy.run({
				root,
				args: [
					"--stage",
					target,
					"--from",
					flags.from,
					"--origin",
					"manual",
					...(flags.ttl ? ["--ttl", flags.ttl] : []),
					...(flags["no-build"] === "true" ? ["--no-build"] : []),
				],
			});
			return;
		}
		const previews = await listPreviews({ root, application });
		switch (subcommand) {
			case "list": {
				if (flags.json === "true") {
					console.log(
						JSON.stringify(
							previews.map((status) => ({
								name: status.preview.name,
								environment: status.preview.environment,
								origin: status.preview.origin,
								deployedAt: status.receipt?.deployedAt ?? null,
								expiresAt: status.preview.expiresAt,
								expired: status.expired,
								cleanup: status.preview.cleanup ?? null,
								url: previewUrl(status) ?? null,
								webApps: status.receipt?.webApps ?? [],
								runtimes: status.receipt?.runtimes ?? [],
							})),
							null,
							"\t",
						),
					);
					return;
				}
				if (previews.length === 0) {
					console.log("no previews deployed");
					return;
				}
				for (const status of previews)
					for (const line of renderPreview(status)) console.log(line);
				return;
			}
			case "reap": {
				const results = await reapPreviews({
					root,
					application,
					dryRun: flags["dry-run"] === "true",
					log: (message) => console.log(`  ${message}`),
				});
				if (results.length === 0) {
					console.log(
						`nothing to reap (${previews.length} preview${previews.length === 1 ? "" : "s"} live)`,
					);
					return;
				}
				for (const result of results) {
					const verb = {
						destroyed: "destroyed",
						"would-destroy": "would destroy",
						skipped: "skipped",
						failed: "failed to destroy",
					}[result.outcome];
					console.log(
						`${verb} ${result.stage}${result.detail ? `: ${result.detail}` : ""}`,
					);
				}
				const failures = results.filter(
					(result) => result.outcome === "failed",
				);
				if (failures.length > 0) {
					// Each named the one way to remove it that works here: a hosted one is removed in the console.
					const config = await loadConfig(root);
					const advice = failures.map((result) => {
						const base = previews.find(
							(status) => status.preview.name === result.stage,
						)?.preview.environment;
						return removePreviewAdvice(
							result.stage,
							base === undefined ? undefined : removalRoute(config, base),
						);
					});
					throw new Error(
						`could not destroy ${failures.map((result) => result.stage).join(", ")}; recorded on each preview, rerun \`telos preview reap\`, or ${advice.join("; ")}`,
					);
				}
				return;
			}
			default:
				throw new Error(USAGE);
		}
	},
};
