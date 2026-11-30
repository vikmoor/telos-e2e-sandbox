import type { ConfigDocument, EnvironmentSpec } from "telos/platform";
import { hostPort } from "~registry/ports/host/host.port.ts";

export type ReadDocument = {
	readonly config: ConfigDocument | null;
	readonly problems: readonly string[];
	readonly environments: Readonly<Record<string, EnvironmentSpec>>;
};

/** Normal reads only understand the current schema. Upgrades run explicitly in the worker. */
export async function readDocument(project: string): Promise<ReadDocument> {
	const config = await hostPort.records.getConfig(project);
	if (!config) return { config: null, problems: [], environments: {} };
	if (config.version !== 5)
		return {
			config: null,
			problems: [
				"This workspace needs a configuration migration. Run workspace sync.",
			],
			environments: {},
		};
	return { config, environments: config.environments, problems: [] };
}
