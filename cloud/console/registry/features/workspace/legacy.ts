import { CONSOLE_RECORDS_PROJECT } from "telos/platform";
import { hostPort } from "~registry/ports/host/host.port.ts";
import type { ArchivedDeploy, StoredDeploy } from "../deploys/history.ts";
import { upgradeDeploy } from "../deploys/history.ts";

/** Older attempts remain visible, but cannot be retried without a frozen request. */
export async function legacyDeploys(): Promise<readonly ArchivedDeploy[]> {
	const raw = await hostPort.secrets.get(
		CONSOLE_RECORDS_PROJECT,
		"deploys",
		"Runs",
	);
	const runs = (raw ? (JSON.parse(raw) as StoredDeploy[]) : []).map(
		upgradeDeploy,
	);
	const jobs = await hostPort.secrets.get(
		CONSOLE_RECORDS_PROJECT,
		"jobs",
		"Jobs",
	);
	if (!jobs) return runs;
	/** A job as the first consoles stored it: `kind` was its action, `app` its project, `stage` its environment. */
	type Flat = Extract<StoredDeploy, { readonly environment: string }>;
	type Job = Record<string, unknown> & {
		readonly app: string;
		readonly stage: string;
		readonly kind: Flat["action"];
		readonly origin?: Flat["origin"];
	};
	const converted = (JSON.parse(jobs) as Job[]).map(
		({ app, stage, kind, origin, ...rest }): ArchivedDeploy =>
			upgradeDeploy({
				...(rest as Omit<
					Flat,
					"project" | "environment" | "action" | "origin"
				>),
				project: app,
				environment: stage === "-" ? "" : stage,
				action: kind,
				origin: origin ?? "manual",
			}),
	);
	return [
		...runs,
		...converted.filter((job) => !runs.some((run) => run.id === job.id)),
	];
}
