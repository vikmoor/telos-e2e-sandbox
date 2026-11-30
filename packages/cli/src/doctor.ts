import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { buildCatalog, catalogPath, generate } from "@telos/compiler";
import {
	type Assignment,
	assignProviders,
	isWholeStage,
	loadConfig,
	loadHost,
	previewContext,
	readStageSecret,
	requiredSecrets,
	resolveDatabases,
	resolveScope,
	type StageScope,
	sliceFor,
	stageShape,
} from "@telos/control-plane";
import {
	claimLabel,
	type HostCheck,
	instanceStage,
	readPlacement,
	targetStage,
} from "telos/platform";
import { toolChecks } from "./tools.ts";

export type DoctorReport = {
	readonly checks: readonly HostCheck[];
	readonly ok: boolean;
};

/** Everything that has to be true before `telos deploy --stage <stage>` can succeed. */
export async function doctor(
	root: string,
	stage?: string,
): Promise<DoctorReport> {
	const checks: HostCheck[] = [];
	const { manifest } = generate(root);
	const catalog = buildCatalog(root, manifest);
	checks.push({
		name: "app",
		ok: true,
		detail: `${catalog.application}: ${catalog.modules.length} module(s), ${catalog.routes.length} route(s)`,
	});
	checks.push(
		existsSync(catalogPath(root))
			? {
					name: "catalog baseline",
					ok: true,
					detail: "telos.catalog.json present",
				}
			: {
					name: "catalog baseline",
					ok: false,
					detail: "no telos.catalog.json; run telos catalog and commit it",
				},
	);
	const drift = spawnSync("bun", ["telos", "db", "check"], {
		cwd: root,
		encoding: "utf8",
	});
	checks.push(
		drift.status === 0
			? { name: "migrations", ok: true, detail: "schema and migrations agree" }
			: {
					name: "migrations",
					ok: false,
					detail:
						"schema has changes no migration captures; run telos db make-migration <name>",
				},
	);
	const host = await loadHost(root, stage);
	checks.push(...(await host.check()));

	if (stage) {
		const shape = stageShape(catalog, stage);
		const loaded = await loadConfig(root, { stage });
		let scope: StageScope | undefined;
		let assignments: readonly Assignment[] | undefined;
		try {
			scope = await resolveScope(loaded, host, shape.application, stage);
			assignments = assignProviders(scope.entry, shape);
			checks.push({
				name: `stage ${stage}`,
				ok: true,
				detail: assignments
					.map(
						(assignment) =>
							`${assignment.provider.name} (${assignment.kinds.join(", ")})`,
					)
					.join(", "),
			});
		} catch (error) {
			checks.push({
				name: `stage ${stage}`,
				ok: false,
				detail: (error as Error).message,
			});
		}
		if (scope && assignments) {
			const { target, entry, previewSettings } = scope;
			const previews = await previewContext(
				loaded,
				host,
				shape.application,
				scope,
			);
			const needed = requiredSecrets(shape, assignments, entry.dns);
			const missing: string[] = [];
			for (const name of needed)
				if (
					(await readStageSecret(host, shape.application, target, name)) ===
					undefined
				)
					missing.push(name);
			checks.push(
				missing.length === 0
					? {
							name: "secrets",
							ok: true,
							detail: needed.length
								? `${needed.length}/${needed.length} set`
								: "none needed",
						}
					: {
							name: "secrets",
							ok: false,
							detail: `missing ${missing.join(", ")}; set with: telos secret set --env ${stage} <Name>`,
						},
			);
			checks.push(
				...(await toolChecks(
					assignments.map((assignment) => assignment.provider.name),
				)),
			);
			if (!isWholeStage(entry.provider)) {
				// Databases are resources: each declared name needs a ready instance bound to it.
				const { bound, toCreate, unbound } = await resolveDatabases({
					host,
					project: shape.application,
					target,
					...(entry.bindings ? { bindings: entry.bindings } : {}),
					declared: shape.databases.map((database) => database.name),
					...(previewSettings
						? {
								rule: (resource: string) =>
									previewSettings.databases?.[resource] ?? previewSettings.data,
							}
						: {}),
				});
				for (const database of bound)
					checks.push({
						name: `database ${database.declared}`,
						ok: true,
						detail: `bound to resource ${database.resource} on ${readPlacement(database.instance.provider)?.provider ?? "?"}`,
					});
				for (const made of toCreate)
					checks.push({
						name: `database ${made.declared}`,
						ok: true,
						detail:
							made.status === "to-resume"
								? `an earlier deploy started making ${made.resource} for ${stage} and did not finish (${claimLabel(made.claim)}); the next deploy finishes it`
								: `will ${made.data === "fork" ? "fork" : "make an empty copy of"} ${instanceStage(made.from)}'s ${made.resource} on deploy`,
					});
				for (const missing of unbound) {
					const where =
						missing.status === "conflict"
							? stage
							: targetStage(missing.instance.owner);
					checks.push({
						name: `database ${missing.declared}`,
						ok: false,
						detail:
							missing.status === "missing"
								? `no resource ${missing.resource} in ${where}; create it: telos resource create database ${missing.resource} --env ${where} --on <provider>`
								: missing.status === "not-ready"
									? `resource ${missing.resource} is ${missing.state.status}`
									: missing.status === "removal-failed"
										? `removing resource ${missing.resource} in ${where} failed (${missing.error}); delete it again: telos resource destroy database ${missing.resource} --env ${where}`
										: missing.status === "foreign" ||
												missing.status === "conflict"
											? missing.problem
											: `resource ${missing.resource} has no connection; provision it again: telos resource create database ${missing.resource} --env ${where}`,
					});
				}
			}
			for (const assignment of assignments) {
				if (assignment.provider.preflight) {
					checks.push(
						...(await assignment.provider.preflight({
							shape: sliceFor(shape, assignment),
							secret: (name) =>
								readStageSecret(host, shape.application, target, name),
							...(previews ? { previews } : {}),
						})),
					);
				}
			}
		}
	}
	return { checks, ok: checks.every((check) => check.ok) };
}

export function renderDoctor(report: DoctorReport): string {
	return report.checks
		.map((check) => `  ${check.ok ? "✓" : "✗"} ${check.name}: ${check.detail}`)
		.join("\n");
}
