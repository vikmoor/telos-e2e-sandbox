import { useState } from "react";
import { registry } from "~telos/browser";
import { isUnauthorized, messageOf, signOut } from "../../session.ts";
import { useToast } from "../../ui.tsx";
import type { SettingsRevision } from "../canvas/revision.ts";
import { KIND_WORD } from "../../words.ts";
import { isExternal, type Resource } from "./status.ts";

type Spec = NonNullable<
	Awaited<ReturnType<typeof registry.getConfig>>["config"]
>["environments"][string];
type PreviewRule = "fork" | "fresh" | "share";
const PREVIEW_RULES: readonly (readonly [PreviewRule, string])[] = [
	["fork", "Copy with data"],
	["fresh", "Start empty"],
	["share", "Share this database"],
];
const ruleWord = (rule: PreviewRule) =>
	PREVIEW_RULES.find(([r]) => r === rule)?.[1] ?? rule;

/**
 * What each preview of this environment gets for each database: a copy, an
 * empty one, or this environment's own. A choice applies as it is made, as
 * a binding does, and the toast that says so can undo it.
 */
export function InPreviews({
	project,
	environment,
	spec,
	revision,
	resources,
	only,
	reloadConfig,
	revisions,
}: {
	readonly project: string;
	readonly environment: string;
	readonly spec: Spec;
	readonly revision: string;
	readonly resources: readonly Resource[];
	/** Show only this resource's row; saving still keeps every other rule. */
	readonly only?: string;
	/** Fetch the configuration again: after a save, and after a failed one in case a newer revision was why. */
	readonly reloadConfig: () => void;
	/** The canvas's one settings revision, told of each save; the save still names the revision `spec` was read at. */
	readonly revisions?: SettingsRevision;
}) {
	const fallback: PreviewRule = spec.previews?.data ?? "fork";
	const written = spec.previews?.databases ?? {};
	// The choice being saved, shown at once; cleared when the save ends, by which time the configuration says it.
	const [saving, setSaving] = useState<{ readonly name: string; readonly rule: PreviewRule } | null>(null);
	const [error, setError] = useState<string | null>(null);
	const toast = useToast();
	const ruleOf = (name: string): PreviewRule =>
		saving?.name === name ? saving.rule : (written[name] ?? fallback);
	const save = async (name: string, rule: PreviewRule, from: Spec, at: string, undo: boolean) => {
		const before = from.previews?.databases?.[name] ?? from.previews?.data ?? "fork";
		setSaving({ name, rule });
		setError(null);
		try {
			// Only a rule that differs from the environment's default is written down.
			const databases: Record<string, PreviewRule> = { ...(from.previews?.databases ?? {}) };
			if (rule === (from.previews?.data ?? "fork")) delete databases[name];
			else databases[name] = rule;
			const { databases: _databases, ...rest } = from.previews ?? {};
			const next: Spec = {
				...from,
				previews: Object.keys(databases).length > 0 ? { ...rest, databases } : rest,
			};
			const write = () => registry.saveEnvironment({ project, environment, spec: next, revision: at });
			const saved = await (revisions ? revisions.write(write) : write());
			toast(
				undo
					? `Undone: previews get “${ruleWord(rule)}” for ${name} again`
					: `New previews get “${ruleWord(rule)}” for ${name}`,
				false,
				undo
					? undefined
					: {
							label: "Undo",
							run: () => void save(name, before, next, saved.revision, true),
						},
			);
		} catch (failure) {
			if (isUnauthorized(failure)) void signOut();
			setError(messageOf(failure));
		} finally {
			setSaving(null);
			reloadConfig();
		}
	};
	const fallbackWord = ruleWord(fallback);
	return (
		<>
			<p className="small muted editor-note">
				What each new preview of {environment} gets. The default for{" "}
				{environment} is “{fallbackWord}”.
			</p>
			<ul className="canvas-rows">
				{resources
					.filter((resource) => !only || resource.name === only)
					.map((resource) => (
						<li key={`${resource.kind}:${resource.name}`}>
							<span>
								<strong>{resource.name}</strong>
								<span className="resource-caption">{KIND_WORD[resource.kind]}</span>
							</span>
							{isExternal(resource) ? (
								<span className="small">
									Previews always use this database
									<span className="resource-caption">
										Telos cannot copy a database it does not run.
									</span>
								</span>
							) : (
								<select
									className="input editor-select"
									aria-label={`What each preview gets for ${resource.name}`}
									value={ruleOf(resource.name)}
									disabled={saving !== null || !revision}
									onChange={(e) =>
										void save(resource.name, e.target.value as PreviewRule, spec, revision, false)
									}
								>
									{PREVIEW_RULES.map(([rule, label]) => (
										<option key={rule} value={rule}>
											{label}
											{rule === fallback ? " (default)" : ""}
										</option>
									))}
								</select>
							)}
						</li>
					))}
			</ul>
			{resources.some((r) => (!only || r.name === only) && !isExternal(r) && ruleOf(r.name) === "share") && (
				<p className="notice small editor-note">
					Previews read and write {environment}'s own database: a preview can
					change or delete {environment}'s data.
				</p>
			)}
			{error && (
				<p className="notice error editor-note" role="alert">
					{error}
				</p>
			)}
			<p className="small muted">
				Applies to previews created after this. Existing previews keep what they have.
			</p>
		</>
	);
}
