import {
	type DeploymentPlan,
	findConnection,
	type Host,
	legacyProviderSecret,
	PROJECT_SECRETS_STAGE,
	parseConnectionId,
	type Target,
	targetEnvironment,
	targetStage,
	usableConnection,
	WORKSPACE_CONNECTIONS,
} from "telos/platform";
import { connectionOfSecret } from "./document.ts";
import type { Assignment } from "./program.ts";
import type { StageScope } from "./scope.ts";
import { requiredSecrets } from "./stage.ts";

/** A stage secret from the host (`findStageSecret`). */
export async function readStageSecret(
	host: Host,
	project: string,
	target: Target,
	name: string,
): Promise<string | undefined> {
	return (await findStageSecret(host, project, target, name))?.value;
}

/** Where the workspace keeps its connections and any shared custom secrets every project may read. */
export const SHARED_SECRETS = WORKSPACE_CONNECTIONS;

export type SecretSource =
	| "stage"
	| "base"
	| "project"
	| "connection"
	| "shared";

/**
 * A stage's secret and where it came from, looked up in order: the stage,
 * a preview's base, the project, a workspace connection, the workspace's
 * shared secrets. A `connection:<id>` name is only ever read from that
 * connection's record.
 */
export async function findStageSecret(
	host: Host,
	project: string,
	target: Target,
	name: string,
): Promise<
	{ readonly value: string; readonly source: SecretSource } | undefined
> {
	const stage = targetStage(target);
	const connectionValue = async (id: string) => {
		const parsed = parseConnectionId(id);
		if (!parsed) return undefined;
		const record = usableConnection(
			await findConnection(host, parsed.provider, id),
		);
		return record?.credential.type === "api-key"
			? record.credential.value
			: undefined;
	};
	const referenced = connectionOfSecret(name);
	if (referenced !== undefined) {
		const value = await connectionValue(referenced);
		return value !== undefined ? { value, source: "connection" } : undefined;
	}
	const own = await host.secrets.get(project, stage, name);
	if (own !== undefined) return { value: own, source: "stage" };
	if (target.kind === "preview") {
		const base = await host.secrets.get(project, target.environment, name);
		if (base !== undefined) return { value: base, source: "base" };
	}
	const projectWide = await host.secrets.get(
		project,
		PROJECT_SECRETS_STAGE,
		name,
	);
	if (projectWide !== undefined)
		return { value: projectWide, source: "project" };
	const legacy = legacyProviderSecret(name);
	if (legacy) {
		const value = await connectionValue(
			legacy.name ? `${legacy.provider}:${legacy.name}` : legacy.provider,
		);
		if (value !== undefined) return { value, source: "connection" };
	}
	const workspace = await host.secrets.get(
		SHARED_SECRETS.project,
		SHARED_SECRETS.stage,
		name,
	);
	return workspace !== undefined
		? { value: workspace, source: "shared" }
		: undefined;
}

/** Resolve a stage's secrets from the host. Missing values fail, since a deployed process cannot start without them. */
export async function stageSecrets(
	host: Host,
	scope: StageScope,
	plan: DeploymentPlan,
	assignments: readonly Assignment[],
): Promise<Readonly<Record<string, string>>> {
	const values: Record<string, string> = {};
	const missing: string[] = [];
	for (const name of requiredSecrets(plan, assignments, scope.entry.dns)) {
		const value = await readStageSecret(
			host,
			plan.application,
			scope.target,
			name,
		);
		if (value === undefined) missing.push(name);
		else values[name] = value;
	}
	if (missing.length > 0) {
		throw new Error(
			`Environment "${plan.stage}" needs a value for secret(s) ${missing.join(", ")}. Set each with: telos secret set --env ${targetEnvironment(scope.target)} <Name>, or connect the provider under Workspace, Connections.`,
		);
	}
	return values;
}

export function secretReader(
	secrets: Readonly<Record<string, string>>,
	stage: string,
): (name: string) => string {
	return (name) => {
		const value = secrets[name];
		if (value === undefined)
			throw new Error(
				`Secret "${name}" is not set for stage "${stage}"; set it with: telos secret set --env ${stage} ${name}`,
			);
		return value;
	};
}
