import {
	type ResolvedBindings,
	resolveBindings,
} from "@telos/control-plane/bindings";
import {
	type ConfigDocument,
	type PreviewRecord,
	previewDataRule,
	type ResourceRecord,
	type Target,
	targetEnvironment,
} from "telos/platform";
import { hostPort } from "~registry/ports/host/host.port.ts";

/**
 * What answers each declared database of `target`, through the control
 * plane's `resolveBindings`: the one place the console asks it. Its bindings
 * are its own environment's, or a preview's base's; a preview's decisions
 * are its record's, and the rest follow its base's preview settings as its
 * next deploy would decide them. What the caller has already read is passed
 * in; the rest is read here.
 */
export async function targetBindings(input: {
	readonly project: string;
	readonly target: Target;
	readonly config: ConfigDocument | null | undefined;
	readonly declared: readonly string[];
	readonly instances?: readonly ResourceRecord[];
	readonly previews?: readonly PreviewRecord[];
}): Promise<ResolvedBindings> {
	const { project, target, config } = input;
	const environment = config?.environments[targetEnvironment(target)];
	const instances =
		input.instances ?? (await hostPort.records.listResources(project));
	let uses: ResolvedBindings["uses"] = [];
	if (target.kind === "preview") {
		const record = input.previews
			? input.previews.find((preview) => preview.name === target.name)
			: await hostPort.records.getPreview(project, target.name);
		uses = record?.resources ?? [];
	}
	const settings = environment?.previews;
	return resolveBindings({
		target,
		bindings: environment?.bindings,
		declared: input.declared,
		instances,
		uses,
		rule: (resource) => previewDataRule(settings, resource),
	});
}
