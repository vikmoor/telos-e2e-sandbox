import { createHash } from "node:crypto";
import { fail, ok } from "telos/api";
import { clock } from "telos/clock";
import {
	type ComponentNames,
	type ConfigDocument,
	canonicalJson,
	environmentNameProblem,
	isPullRequestPreviewName,
	type ProviderSpec,
	readPlacement,
	retiredSettingProblems,
	type StoredConfigDocument,
	type Target,
	targetEnvironment,
	upgradeConfigDocument,
	validateConfigDocument,
} from "telos/platform";
import { hostPort } from "~registry/ports/host/host.port.ts";
import { admitWork } from "../projects/admission.ts";
import {
	configuredEnvironments,
	environmentRemovalProblems,
	projectInventory,
} from "../projects/ownership.ts";
import { declaredComponents } from "../resources/declared.ts";

/**
 * The revision of a project's settings document exactly as stored, for
 * optimistic concurrency: a save names the revision it was edited from and
 * is refused when the document has changed since. It also seals a frozen
 * document handed to a deploy, which checks it. Any change counts, the
 * save time and key order included; it says nothing about what a deploy
 * would do. For that, see `deploymentSettingsRevision`.
 */
export const documentRevision = (
	document: StoredConfigDocument | null | undefined,
): string =>
	createHash("sha256")
		.update(JSON.stringify(document ?? null))
		.digest("hex");

/**
 * The settings a target deploys with, as one revision: an environment's
 * own `EnvironmentSpec`, or for a preview its base's. Computed from the
 * settings alone, canonically, so saving another environment, or saving
 * the same settings again, leaves it as it was. A deploy records it; two
 * deploys of one commit with the same revision deploy the same thing, and
 * an approval holds only while it is unchanged.
 */
export function deploymentSettingsRevision(
	config: ConfigDocument | null | undefined,
	target: Target,
): string {
	const spec = config?.environments[targetEnvironment(target)];
	return createHash("sha256")
		.update(canonicalJson(spec ?? null))
		.digest("hex");
}

/**
 * A stored document in today's shape, or undefined when it cannot be read
 * as one: a version 2 document that places whole kinds needs the
 * application's declared names to upgrade.
 */
export function currentDocument(
	stored: StoredConfigDocument | null | undefined,
	names?: ComponentNames,
): ConfigDocument | undefined {
	if (!stored) return undefined;
	const upgraded = upgradeConfigDocument(stored, names) as
		| StoredConfigDocument
		| undefined;
	return upgraded?.version === 5 ? upgraded : undefined;
}

/** The environments a stored document names, in whichever shape it was written. */
const storedEnvironments = configuredEnvironments;

/**
 * The environments whose deployment settings differ between two documents.
 * When the earlier one cannot be read in today's shape, every environment
 * either names counts as changed.
 */
export function changedEnvironments(
	before: StoredConfigDocument | undefined,
	after: ConfigDocument,
): ReadonlySet<string> {
	const earlier = before ? currentDocument(before) : undefined;
	const names = new Set([
		...storedEnvironments(before),
		...Object.keys(after.environments),
	]);
	if (before && !earlier) return names;
	return new Set(
		[...names].filter((name) => {
			const target = { kind: "environment", name } as const;
			return (
				deploymentSettingsRevision(earlier, target) !==
				deploymentSettingsRevision(after, target)
			);
		}),
	);
}

/** Hosted settings have one authority. Code only declares application resources. */
export function hostedProblems(config: ConfigDocument): string[] {
	const problems = [
		...retiredSettingProblems(config),
		...validateConfigDocument(config),
	];
	if (problems.length) return problems;
	const branches = new Set<string>();
	// A pull request preview's name is refused by `validateConfigDocument` (`environmentNameProblem`).
	for (const [name, spec] of Object.entries(config.environments)) {
		if (
			!spec.branch ||
			!/^[\w./-]+$/u.test(spec.branch) ||
			spec.branch.includes("..") ||
			spec.branch.startsWith("-") ||
			spec.branch.endsWith("/")
		)
			problems.push(
				`${name}: choose a Git branch (letters, numbers, /, ., _, -).`,
			);
		else if (branches.has(spec.branch))
			problems.push(
				`${name}: another environment already follows ${spec.branch}.`,
			);
		else branches.add(spec.branch);
		if (spec.previews?.prefix !== undefined)
			problems.push(
				`${name}: previews of pull requests are named pr-<number>; previews.prefix is not set in the console.`,
			);
		const placements: ProviderSpec[] = [
			spec.provider,
			...(spec.dns ? [spec.dns] : []),
			...Object.values(spec.services ?? {}).flatMap((services) =>
				Object.values(services),
			),
		];
		for (const placement of placements) {
			const { provider, options } = readPlacement(placement) ?? {};
			if (provider === "aws" && options) {
				for (const [field, min, max] of [
					["memoryMb", 128, 10240],
					["timeoutSeconds", 1, 900],
				] as const) {
					const value = options[field];
					if (
						value !== undefined &&
						(typeof value !== "number" ||
							!Number.isInteger(value) ||
							value < min ||
							value > max)
					)
						problems.push(
							`${name}: ${field} must be a whole number from ${min} to ${max}.`,
						);
				}
			}
			if (provider === "local")
				problems.push(
					`${name}: local development is configured on your machine, not in the console.`,
				);
			if (
				options &&
				[
					"profile",
					"assumeRole",
					"account",
					"apiKeySecret",
					"tokenSecret",
				].some((key) => options[key] !== undefined)
			)
				problems.push(
					`${name}: select a workspace connection instead of supplying credentials in configuration.`,
				);
		}
	}
	return problems;
}

export async function saveSettings(
	project: string,
	config: ConfigDocument,
	revision: string,
) {
	// A project being forgotten keeps its settings as they are.
	await admitWork(project);
	const stored = await hostPort.records.getConfig(project);
	if (documentRevision(stored) !== revision)
		return fail("conflict", "Settings changed. Reload before saving.");
	const problems = [...hostedProblems(config)];
	for (const [name, spec] of Object.entries(config.environments))
		problems.push(
			...validateConfigDocument(
				{ version: 5, environments: { [name]: spec } },
				await declaredComponents(
					project,
					{ kind: "environment", name },
					spec.branch,
				),
			),
		);
	// A new environment cannot take a preview's name: the preview's resources would read as the environment's.
	const previews = await hostPort.records.listPreviews(project);
	for (const name of Object.keys(config.environments)) {
		if (storedEnvironments(stored).includes(name)) continue;
		const reserved = environmentNameProblem(name, previews);
		if (reserved && !isPullRequestPreviewName(name)) problems.push(reserved);
	}
	if (problems.length)
		return fail("invalidConfig", [...new Set(problems)].join("\n"), [
			...new Set(problems),
		]);
	const next = { ...config, updatedAt: clock.iso() };
	// Only approvals of previews whose base's settings change stop holding.
	const changed = changedEnvironments(stored, next);
	// Never orphan live infrastructure by deleting its only configuration. Checked
	// after everything else, close before the conditional write, so as little as possible can start in between.
	const removed = storedEnvironments(stored).filter(
		(name) => !config.environments[name],
	);
	if (removed.length > 0) {
		const inventory = await projectInventory(project, { work: true });
		const held = removed.flatMap((name) =>
			environmentRemovalProblems(inventory, name),
		);
		if (held.length > 0)
			return fail(
				"invalidConfig",
				"Remove the environment's resources and previews, and finish active deployments, before removing its configuration.",
				[...new Set(held)],
			);
	}
	const { invalidateApprovals } = await import("../pulls/reviews.ts");
	await invalidateApprovals(project, changed);
	if (!(await hostPort.records.putConfigIfUnchanged(project, next, stored)))
		return fail("conflict", "Settings changed. Reload before saving.");
	await invalidateApprovals(project, changed);
	return ok({ config: next, revision: documentRevision(next) });
}
