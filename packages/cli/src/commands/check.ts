import { compileApplication, compileDesign } from "@telos/compiler";
import { parseArgs } from "../args.ts";
import type { Command } from "../index.ts";

export const check: Command = {
	name: "check",
	summary:
		"Typecheck and verify declarations; --design checks only the design slice and reports implementation work",
	async run({ root, args }) {
		const { flags } = parseArgs(args);
		const json = flags.json === "true";
		if (flags.design !== "true") {
			const manifest = compileApplication(root);
			if (json) {
				console.log(
					JSON.stringify(
						{
							ok: true,
							mode: "full",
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
				`${manifest.app.name}: ok (${manifest.modules.length} module(s), ${manifest.apis.length} endpoint(s), ${manifest.ports.length} port(s))`,
			);
			return;
		}

		const result = compileDesign(root, {
			checkWeb: flags.web === "true",
		});
		if (json) {
			console.log(
				JSON.stringify(
					{
						ok: true,
						mode: "design",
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
			`${result.manifest.app.name}: design ok (${result.manifest.modules.length} module(s), ${result.endpoints.length} endpoint(s), ${result.ports.length} port(s), ${result.behaviorTests.length} behavior test(s))`,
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
		if (result.compatibility.length > 0) {
			console.log("\nCatalog compatibility warnings:");
			for (const warning of result.compatibility) {
				console.log(
					`  [${warning.severity}] ${warning.address}: ${warning.message}`,
				);
			}
		}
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
