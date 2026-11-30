import { createHash } from "node:crypto";
import { generate } from "@telos/compiler";
import {
	loadConfig,
	materializeConfig,
	overrideConfig,
	remoteHost,
	stageConfig,
} from "@telos/control-plane";
import { awsHost } from "@telos/provider-aws";
import {
	type ConsoleResourceJob,
	type Host,
	isResourceKind,
	isTarget,
	RESOURCE_JOB_ENV,
	type ReceivedDeploySnapshot,
	type Target,
	targetEnvironment,
} from "telos/platform";

export function runnerSnapshot(): ReceivedDeploySnapshot | undefined {
	const raw = process.env.TELOS_CONSOLE_SNAPSHOT;
	if (!raw) return undefined;
	const snapshot = JSON.parse(raw) as ReceivedDeploySnapshot;
	const revision = createHash("sha256")
		.update(JSON.stringify(snapshot.config))
		.digest("hex");
	if (!snapshot.runId || !snapshot.sha || snapshot.configRevision !== revision)
		throw new Error("Invalid console deployment snapshot");
	const deploys =
		snapshot.action !== undefined || snapshot.target !== undefined;
	if (
		deploys &&
		((snapshot.action !== "deploy" && snapshot.action !== "destroy") ||
			!isTarget(snapshot.target))
	)
		throw new Error("Invalid console deployment snapshot: its target");
	return snapshot;
}

/**
 * The target a console run deploys or removes, as the console resolved it
 * when the run was requested, or undefined outside a console job. The
 * worker acts on exactly it and never classifies the stage. Refused when
 * the snapshot names no target or another action than the command's.
 */
export function runnerTarget(action: "deploy" | "destroy"): Target | undefined {
	const snapshot = runnerSnapshot();
	if (!snapshot) return undefined;
	if (!snapshot.target)
		throw new Error(
			`This console job's snapshot names no target to ${action}: it is not a deploy run's.`,
		);
	if (snapshot.action !== action)
		throw new Error(
			`This console run is a ${snapshot.action}, not a ${action}.`,
		);
	return snapshot.target;
}
/**
 * The instance and owner a console resource job works on, as the console
 * resolved them when the job was requested (`ConsoleResourceJob`), or
 * undefined outside a console resource job. Refused when it is malformed.
 */
export function runnerResourceJob(): ConsoleResourceJob | undefined {
	const raw = process.env[RESOURCE_JOB_ENV];
	if (!raw) return undefined;
	const job = JSON.parse(raw) as Partial<
		Record<keyof ConsoleResourceJob, unknown>
	>;
	if (
		typeof job.job !== "string" ||
		typeof job.project !== "string" ||
		(job.action !== "create" && job.action !== "destroy") ||
		typeof job.kind !== "string" ||
		!isResourceKind(job.kind) ||
		typeof job.name !== "string" ||
		!isTarget(job.owner)
	)
		throw new Error("Invalid console resource job: its instance or owner");
	return {
		job: job.job,
		project: job.project,
		action: job.action,
		kind: job.kind,
		name: job.name,
		owner: job.owner,
	};
}

/**
 * The workspace a console job runs against, named by the worker rather than
 * by any config file: work on resources belongs to no repository.
 * Prefers the hosted Control Plane Runner API (`TELOS_API_URL` + `TELOS_JOB_TOKEN`),
 * falling back to `TELOS_CONSOLE_HOST` for direct AWS host execution.
 */
export function runnerHost(): Host | undefined {
	const apiUrl = process.env.TELOS_API_URL;
	const token = process.env.TELOS_JOB_TOKEN;
	if (apiUrl && token) return remoteHost({ apiUrl, token });
	const raw = process.env.TELOS_CONSOLE_HOST;
	if (!raw) return undefined;
	const settings = JSON.parse(raw) as {
		account: string;
		region: string;
		bucket?: string;
		kmsAlias?: string;
	};
	return awsHost({ ...settings, profile: "ambient" });
}

/**
 * Hosted workers ignore environment configuration in the checked-out
 * repository: the run's frozen document is the configuration. Only the
 * environment the run's target needs (its own, or a preview's base) is
 * materialized, its providers made and its connections read; every other
 * is kept by name and settings alone (`materializeConfig`'s `only`), so a
 * connection only an unrelated environment of the frozen document names,
 * since removed, does not stop the run. A job with no target (an
 * inspection) is materialized whole; a deploy or removal without one is
 * refused (`runnerTarget`).
 */
export async function prepareConsoleRunner(
	root: string,
	command?: { readonly name: string },
): Promise<void> {
	const snapshot = runnerSnapshot();
	if (!snapshot) return;
	if (generate(root).manifest.app.name !== snapshot.project)
		throw new Error(
			"Repository application name does not match the console project",
		);
	const host = runnerHost();
	if (!host) throw new Error("Console worker is missing its workspace");
	const environment = runnerEnvironment(snapshot, command);
	const config = await materializeConfig(snapshot.config, {
		root,
		project: snapshot.project,
		host,
		...(environment !== undefined ? { only: environment } : {}),
	});
	overrideConfig(root, config);
}

/**
 * The environment a console job's target needs (`targetEnvironment`), or
 * undefined for a job with no target, for which every environment is
 * materialized. A deploy or removal without its target is refused.
 */
export function runnerEnvironment(
	snapshot: ReceivedDeploySnapshot,
	command: { readonly name: string } | undefined,
): string | undefined {
	const target =
		command?.name === "deploy" || command?.name === "destroy"
			? runnerTarget(command.name)
			: snapshot.target;
	return target && targetEnvironment(target);
}
export async function requireLocalOrConsole(
	root: string,
	stage: string,
	from?: string,
): Promise<void> {
	if (runnerSnapshot()) return;
	const config = await loadConfig(root, { stage: from ? undefined : stage });
	if (
		Object.values(config.environments).every(
			(entry) => entry.provider.name === "local",
		)
	)
		return;
	if (stageConfig(config, from ?? stage).provider.name !== "local")
		throw new Error(
			"Hosted deployments are managed by Telos Console. Open the environment there to deploy or remove it.",
		);
}
