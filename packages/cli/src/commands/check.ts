import {
	type CompatibilityWarning,
	compareCompatibility,
	compileApplication,
	compileDesign,
} from "@telos/compiler";
import { parseArgs } from "../args.ts";
import { comparisonRef, withGitRevision } from "../git-revision.ts";
import type { Command } from "../index.ts";

function reportCompatibility(
	baseline: { ref: string; commit: string } | undefined,
	diagnostics: readonly CompatibilityWarning[],
): void {
	if (!baseline) return;
	console.log(
		`  compared with ${baseline.ref} (${baseline.commit.slice(0, 12)})`,
	);
	for (const warning of diagnostics)
		console.log(
			`  [${warning.severity}] ${warning.address}: ${warning.message}`,
		);
}

export const check: Command = {
	name: "check",
	summary:
		"Validate declarations; use --against <git-ref> to check compatibility",
	help: "Usage: telos check [--design [--web]] [--against <git-ref>] [--json]",
	async run({ root, args }) {
		const { flags } = parseArgs(args);
		const ref = comparisonRef(flags.against);
		const baseline = ref
			? withGitRevision(root, ref, compileApplication)
			: undefined;
		const comparison =
			ref && baseline ? { ref, commit: baseline.commit } : undefined;
		const json = flags.json === "true";
		if (flags.design !== "true") {
			const manifest = compileApplication(root);
			const compatibility = baseline
				? compareCompatibility(baseline.value, manifest)
				: [];
			const ok = !compatibility.some(({ severity }) => severity === "breaking");
			if (!ok) process.exitCode = 1;
			if (json) {
				console.log(
					JSON.stringify(
						{
							ok,
							mode: "full",
							...(comparison ? { baseline: comparison, compatibility } : {}),
							app: manifest.app.name,
							modules: manifest.modules.length,
							endpoints: manifest.apis.length,
							ports: manifest.ports.length,
						},
						null,
						"\t",
					),
				);
				return;
			}
			console.log(
				`${manifest.app.name}: ${ok ? "ok" : "compatibility check failed"} (${manifest.modules.length} module(s), ${manifest.apis.length} endpoint(s), ${manifest.ports.length} port(s))`,
			);
			reportCompatibility(comparison, compatibility);
			return;
		}

		const result = compileDesign(root, {
			checkWeb: flags.web === "true",
			...(baseline ? { baselineManifest: baseline.value } : {}),
		});
		const ok = !result.compatibility.some(
			({ severity }) => severity === "breaking",
		);
		if (!ok) process.exitCode = 1;
		if (json) {
			console.log(
				JSON.stringify(
					{
						ok,
						mode: "design",
						...(comparison ? { baseline: comparison } : {}),
						app: result.manifest.app.name,
						behaviorTests: result.behaviorTests,
						endpoints: result.endpoints,
						ports: result.ports,
						compatibility: result.compatibility,
						contractBoundaries: result.contractBoundaries,
						webConsumers: result.webConsumers,
					},
					null,
					"\t",
				),
			);
			return;
		}

		const pendingEndpoints = result.endpoints.filter(
			(ep) =>
				ep.implementation !== "ok" || ep.declaration === "contract_unknown",
		);
		const pendingPorts = result.ports.filter((p) => p.implementation !== "ok");
		console.log(
			`${result.manifest.app.name}: ${ok ? "design ok" : "design compatibility check failed"} (${result.manifest.modules.length} module(s), ${result.endpoints.length} endpoint(s), ${result.ports.length} port(s), ${result.behaviorTests.length} behavior test(s))`,
		);
		if (pendingEndpoints.length > 0 || pendingPorts.length > 0) {
			console.log("\nImplementation work queue:");
			for (const ep of pendingEndpoints) {
				const reason = ep.diagnostics[0]?.message
					? ` — ${ep.diagnostics[0].message}`
					: "";
				const badge =
					ep.declaration === "contract_unknown"
						? "contract_unknown"
						: ep.implementation;
				console.log(`  [${badge}] endpoint ${ep.address}${reason}`);
			}
			for (const port of pendingPorts) {
				const reason = port.diagnostics[0]?.message
					? ` — ${port.diagnostics[0].message}`
					: "";
				console.log(`  [${port.implementation}] port ${port.name}${reason}`);
			}
		} else {
			console.log("  implementation: up to date");
		}
		if (result.contractBoundaries.length > 0) {
			console.log("\nContract boundary warnings:");
			for (const warning of result.contractBoundaries) {
				console.log(`  [${warning.ownerKind}] ${warning.message}`);
			}
		}
		reportCompatibility(comparison, result.compatibility);
		if (result.webConsumers.length > 0) {
			console.log("\nWeb consumers:");
			for (const web of result.webConsumers) {
				const detail =
					web.diagnostics.length > 0
						? ` (${web.diagnostics.length} diagnostic(s); first: ${web.diagnostics[0]?.file ?? web.directory}: ${web.diagnostics[0]?.message ?? ""})`
						: "";
				console.log(
					`  [${web.status}] ${web.name} (${web.directory})${detail}`,
				);
			}
		}
	},
};
