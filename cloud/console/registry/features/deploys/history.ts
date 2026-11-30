import type { DeployOrigin, Target } from "telos/platform";
import { CONSOLE_RECORDS_PROJECT, CONSOLE_STORES } from "telos/platform";
import { hostPort } from "~registry/ports/host/host.port.ts";
import type { Deploy } from "./reporting.ts";

/**
 * A deploy made outside the console, by the CLI, before the workspace
 * migration: known from its receipt, with no run, request, or settings
 * revision behind it. Kept in archived history only.
 */
export type CliDeploy = Omit<
	Deploy,
	"kind" | "origin" | "settingsRevision" | "rollbackOf" | "phase"
> & { readonly kind: "cli" };

/**
 * A bulk preview cleanup from before each preview was removed on its own:
 * it had no single target. Kept in archived history only.
 */
export type ReapEntry = Omit<
	Deploy,
	| "kind"
	| "action"
	| "target"
	| "settingsRevision"
	| "rollbackOf"
	| "phase"
	| "receipt"
	| "url"
> & { readonly kind: "reap" };

/** An entry of a project's archived deploy history: a console run, or one of the older kinds of entry. */
export type ArchivedDeploy = Deploy | CliDeploy | ReapEntry;

/** The fields every earlier entry shape kept, as stored. */
type StoredFields = Omit<
	Deploy,
	"kind" | "origin" | "action" | "target" | "settingsRevision"
> & {
	readonly origin: DeployOrigin | "cli";
	readonly action: Deploy["action"] | "reap";
	readonly settingsRevision?: string;
};

/**
 * An archived deploy as stored. Entries archived before entries had a
 * `kind` marked a CLI deploy with `origin: "cli"` and a bulk cleanup with
 * `action: "reap"` and `target: null`; entries archived before deploys
 * carried a `Target` named the stage deployed as `environment`, with a
 * preview's base under `from`, and the whole settings document's revision
 * as `configRevision`.
 */
export type StoredDeploy =
	| ArchivedDeploy
	| (StoredFields & {
			readonly kind?: undefined;
			readonly target: Target | null;
	  })
	| (StoredFields & {
			readonly kind?: undefined;
			readonly target?: undefined;
			readonly environment: string;
			readonly from?: string;
			readonly configRevision?: string;
	  });

/**
 * An archived deploy in today's shape. A bulk cleanup ("reap") is a
 * `ReapEntry` and a deploy by the CLI a `CliDeploy`. Any other entry is a
 * console run, whose stage is a preview of `from` when it named one, else
 * an environment, as it was shown before. The old document revision is
 * dropped: it is not a deployment-settings revision.
 */
export function upgradeDeploy(stored: StoredDeploy): ArchivedDeploy {
	if (stored.kind !== undefined) return stored;
	const { kind: _kind, origin, action, settingsRevision, ...fields } = stored;
	const {
		target: storedTarget,
		environment,
		from,
		configRevision: _configRevision,
		...rest
	} = fields as typeof fields & {
		readonly target?: Target | null;
		readonly environment?: string;
		readonly from?: string;
		readonly configRevision?: string;
	};
	if (action === "reap")
		return {
			...rest,
			kind: "reap",
			origin: origin === "cli" ? "manual" : origin,
		};
	const target: Target =
		storedTarget ??
		(from && environment
			? { kind: "preview", name: environment, environment: from }
			: { kind: "environment", name: environment ?? "" });
	if (origin === "cli") return { ...rest, kind: "cli", action, target };
	return {
		...rest,
		kind: "run",
		origin,
		action,
		target,
		...(settingsRevision !== undefined ? { settingsRevision } : {}),
	};
}

function parseHistory(raw: string | undefined): ArchivedDeploy[] {
	return raw ? (JSON.parse(raw) as StoredDeploy[]).map(upgradeDeploy) : [];
}

export async function readHistory(
	project: string,
): Promise<readonly ArchivedDeploy[]> {
	return parseHistory(
		await hostPort.secrets.get(
			CONSOLE_RECORDS_PROJECT,
			CONSOLE_STORES.history.stage,
			project,
		),
	);
}

/** Remove a project's archived history: what forgetting the project removes (`forgetProject`), so a project made again under the name reads none of it. */
export async function forgetHistory(project: string): Promise<void> {
	await hostPort.secrets.unset(
		CONSOLE_RECORDS_PROJECT,
		CONSOLE_STORES.history.stage,
		project,
	);
}

/** Store finished attempts before compacting the active run queue. */
export async function archiveHistory(
	deploys: readonly ArchivedDeploy[],
): Promise<void> {
	const store = hostPort.secrets;
	for (const project of new Set(deploys.map((d) => d.project))) {
		let saved = false;
		for (let attempt = 0; attempt < 5 && !saved; attempt++) {
			const raw = await store.get(
				CONSOLE_RECORDS_PROJECT,
				CONSOLE_STORES.history.stage,
				project,
			);
			const old = parseHistory(raw);
			const all = [
				...new Map(
					[...old, ...deploys.filter((d) => d.project === project)].map((d) => [
						d.id,
						d,
					]),
				).values(),
			];
			saved = await store.compareAndSet(
				CONSOLE_RECORDS_PROJECT,
				CONSOLE_STORES.history.stage,
				project,
				raw,
				JSON.stringify(all),
			);
		}
		if (!saved) throw new Error("Deployment history is busy; retry.");
	}
}
