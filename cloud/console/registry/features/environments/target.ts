import { resolveTarget, type Target } from "telos/platform";
import {
	environmentsOf,
	type ProjectEnvironment,
	type ProjectInventory,
	projectInventory,
} from "../projects/ownership.ts";

/** A project's environments (`environmentsOf`) and previews, and what a name among them refers to. */
export type ProjectTargets = {
	readonly inventory: ProjectInventory;
	readonly environments: readonly ProjectEnvironment[];
	/** What a name refers to, through `resolveTarget`. */
	readonly target: (name: string) => Target;
};

export async function projectTargets(project: string): Promise<ProjectTargets> {
	const inventory = await projectInventory(project);
	const environments = environmentsOf(inventory);
	return {
		inventory,
		environments,
		target: (name) =>
			resolveTarget(name, {
				environments: environments.map((environment) => environment.name),
				previews: inventory.previews,
			}),
	};
}

/**
 * What an `:environment` in a route names. Routes under
 * `/projects/:project/environments/:environment` accept a preview's name
 * too; each handler that treats the two differently resolves the name here
 * once, at the edge, and passes the target inward. The environments it
 * knows are the project's, as `environmentsOf` defines them.
 */
export async function environmentTarget(
	project: string,
	name: string,
): Promise<Target> {
	return (await projectTargets(project)).target(name);
}
