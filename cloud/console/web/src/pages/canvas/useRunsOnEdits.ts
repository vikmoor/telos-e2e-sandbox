import { useCallback, useState } from "react";
import { registry } from "~telos/browser";
import { isUnauthorized, messageOf, signOut } from "../../session.ts";
import { announceEdit } from "../../settingsEdits.ts";
import {
	type ToastAction,
	UNDO_HINT,
	useDismissToast,
	usePageToast,
} from "../../ui.tsx";
import type { Part } from "./graph.ts";
import type { PendingItem } from "./pending.ts";
import { RevisionConflict, type SettingsRevision } from "./revision.ts";
import {
	type RunsOnValues,
	runsOnRequest,
	sameRunsOn,
	sayResult,
	sayRunsOn,
	valuesOf,
} from "./runsOn.ts";
import type { UndoHistory } from "./undo.ts";

/**
 * Changing what a service runs on from the canvas: its drawer's form, and
 * Revert in the bar of changes. Each save joins the canvas's one history,
 * so Undo and Ctrl Z put back what was there before, and its toast offers
 * Undo until that step is undone some other way.
 */
export function useRunsOnEdits({
	project,
	environment,
	revisions,
	history,
	saved,
	reloadSettings,
	forDeploy,
}: {
	readonly project: string;
	readonly environment: string;
	/** The canvas's one settings revision: every save names it, and moves it on. */
	readonly revisions: SettingsRevision;
	readonly history: Pick<UndoHistory, "record" | "undoEntry">;
	/** Read again what a save changes. */
	readonly saved: () => void;
	/** Read everything about the settings again, after someone else changed them: offered on a refusal. */
	readonly reloadSettings: ToastAction;
	/** Set while "Save and deploy" saves: the deploy queued next takes what is saved. */
	readonly forDeploy?: { readonly current: boolean };
}) {
	const toast = usePageToast();
	const dismiss = useDismissToast();
	const [busy, setBusy] = useState<string | null>(null);

	/**
	 * Write `to` for `part`, which had `from`; rejects with the server's
	 * words when refused. Refused as stale, it is made again when the
	 * service still runs on `from` as someone else's save left it.
	 */
	const write = useCallback(
		async (part: Part, from: RunsOnValues, to: RunsOnValues) => {
			try {
				await announceEdit(project, environment, () =>
					revisions.write(
						(revision) =>
							registry.setServiceRunsOn({
								project,
								environment,
								...runsOnRequest(part, to),
								revision,
							}) as Promise<{ readonly revision?: string } | undefined>,
						async () => {
							const { services } = await registry.environmentApplication({
								project,
								environment,
							});
							const now = services.find(
								(s) => s.kind === part.kind && s.name === part.name,
							)?.target;
							return !!now && sameRunsOn(valuesOf(now), from);
						},
					),
				);
			} finally {
				saved();
			}
		},
		[project, environment, revisions, saved],
	);
	/** Say a refusal: someone else's change offers to read the settings again. */
	const refused = useCallback(
		(failure: unknown) => {
			if (isUnauthorized(failure)) void signOut();
			if (failure instanceof RevisionConflict)
				toast(
					"Someone else changed these settings meanwhile, so this change was not saved.",
					true,
					reloadSettings,
				);
			else toast(messageOf(failure), true);
		},
		[toast, reloadSettings],
	);

	/**
	 * Save `to` for `part`, as `from` was before: recorded in the history,
	 * said in a toast with Undo. Rejects when refused, so a form can say why.
	 */
	const save = useCallback(
		async (part: Part, from: RunsOnValues, to: RunsOnValues, said?: string) => {
			setBusy(part.name);
			try {
				await write(part, from, to);
			} finally {
				setBusy(null);
			}
			const label = `${part.name} · ${sayRunsOn(part, from, to)}`;
			// "Applies on the next deploy" only while it does: not once it is back as deployed.
			const applies = (values: RunsOnValues) =>
				!part.deployedTarget ||
				!sameRunsOn(valuesOf(part.deployedTarget), values)
					? " Applies on the next deploy."
					: "";
			const step =
				(was: RunsOnValues, values: RunsOnValues, words: string) =>
				async () => {
					try {
						await write(part, was, values);
						toast(`${words}.${applies(values)}`, false, undefined, "history");
						return true;
					} catch (failure) {
						refused(failure);
						return false;
					}
				};
			let shown: number | undefined;
			const entry = history.record({
				label,
				// Said as what it leaves: "memory back to 1024 MB (application)".
				undo: step(
					to,
					from,
					`Undid: ${sayResult(part, to, from, "back")} (${part.name})`,
				),
				redo: step(
					from,
					to,
					`Redid: ${sayResult(part, from, to, "again")} (${part.name})`,
				),
				onUndone: () => {
					if (shown !== undefined) dismiss(shown);
				},
			});
			// Saved for a deploy asked for at once ("Save and deploy"): that deploy takes it, so the toast
			// says so and offers no Undo (undoing would only be a change for the deploy after).
			if (forDeploy?.current)
				shown = toast(
					`Saved ${said ?? label} · included in the queued deploy.`,
				);
			else
				shown = toast(`${said ?? label}.${applies(to)}`, false, {
					label: "Undo",
					hint: UNDO_HINT,
					run: () => void history.undoEntry(entry),
				});
		},
		[write, history, toast, dismiss, refused, forDeploy],
	);

	/** Put a service back as the live deploy ran it, from the bar of changes. */
	const revert = useCallback(
		async (item: PendingItem) => {
			const how = item.revert;
			if (how?.kind !== "runs-on" || !how.part.target) return;
			try {
				await save(
					how.part,
					valuesOf(how.part.target),
					valuesOf(how.to),
					`Reverted ${how.part.name} to what is deployed`,
				);
			} catch (failure) {
				refused(failure);
			}
		},
		[save, refused],
	);

	return {
		save,
		revert,
		/** Write without recording a step: for a step made of several writes (Discard all). */
		write,
		refused,
		busy,
	};
}
