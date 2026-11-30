import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { registry } from "~telos/browser";
import { isUnauthorized, messageOf, signOut } from "../../session.ts";
import { announceEdit } from "../../settingsEdits.ts";
import {
	type Loaded,
	type ToastAction,
	UNDO_HINT,
	useDismissToast,
	usePageToast,
} from "../../ui.tsx";
import {
	type Answers,
	answersOf,
	bindRefusal,
	clashes,
	previousOf,
	sayAgain,
	sayBack,
	shows,
	withChanges,
} from "./bindings.ts";
import type { Instances } from "./graph.ts";
import { RevisionConflict, type SettingsRevision } from "./revision.ts";
import type { UndoHistory } from "./undo.ts";

/** A change of bindings on its way: drawn at once, held until a reading of the environment shows it. */
type Edit = {
	readonly changes: Answers;
	/** Saved: it ends when a reading shows it (one asked for before the save does not), or after a while regardless. */
	readonly saved?: boolean;
};

/** How long a saved change is drawn over readings that do not show it yet. */
const HOLD_MS = 8000;

/** "Analytics → Archive", saying a name back on its own database in words. */
export const sayChanges = (changes: Answers) =>
	Object.entries(changes)
		.map(([declared, resource]) =>
			resource === declared
				? `${declared} → its own database`
				: `${declared} → ${resource}`,
		)
		.join(", ");

/** The server's words without the environment it already knows it is in. */
const plain = (message: string) =>
	message.replace(/^Environment "[^"]*": /u, "");

/**
 * Changing which database answers each declared name, from anywhere on the
 * canvas (a dragged line, a line's ×, a drawer's lists): one at a time,
 * shown at once, put back if the server refuses it, and undoable from the
 * toast that says it was done.
 */
export function useBindingEdits({
	project,
	environment,
	instances,
	revisions,
	reload,
	reloadConfig,
	reloadSettings,
	history,
	describe,
}: {
	readonly project: string;
	readonly environment: string;
	readonly instances: Loaded<Instances>;
	/** The canvas's one settings revision: every save names it, and moves it on. */
	readonly revisions: SettingsRevision;
	/** Read the environment again. */
	readonly reload: () => void;
	readonly reloadConfig: () => void;
	/** Read everything about the settings again, after someone else changed them: offered on a refusal. */
	readonly reloadSettings: ToastAction;
	/** The canvas's history: each change saved joins it, so Undo and Ctrl Z undo it. */
	readonly history: Pick<UndoHistory, "record" | "undoEntry">;
	/** A change as the Undo button names it: "worker → Archive". */
	readonly describe: (changes: Answers) => string;
}) {
	const toast = usePageToast();
	const dismiss = useDismissToast();
	const [edit, setEdit] = useState<Edit | null>(null);
	// A saved edit ends once a reading shows it: a reading asked for before the save (a poll
	// already on its way) still shows the old answer, and would put the old line back.
	useEffect(() => {
		if (!edit?.saved) return;
		if (
			instances.state === "error" ||
			(instances.state === "ready" && shows(instances.value, edit.changes))
		) {
			setEdit(null);
			return;
		}
		const timer = setTimeout(() => setEdit(null), HOLD_MS);
		return () => clearTimeout(timer);
	}, [edit, instances]);
	// Whoever waits for the change on its way to land (an Undo pressed meanwhile) goes once it does.
	const idle = useRef<(() => void)[]>([]);
	useEffect(() => {
		if (edit !== null) return;
		const waiting = idle.current;
		idle.current = [];
		for (const resolve of waiting) resolve();
	}, [edit]);
	const view = useMemo(
		() =>
			instances.state === "ready"
				? withChanges(instances.value, edit?.changes ?? {})
				: null,
		[instances, edit],
	);
	const latest = useRef({ instances, view, edit });
	latest.current = { instances, view, edit };

	const apply = useCallback(
		async (
			changes: Answers,
			said?: string,
			/** Undo and Redo run a change again through here; it is already in the history, and waits for a change on its way. */
			{
				record = true,
				quiet = false,
				kind,
			}: {
				readonly record?: boolean;
				/** Part of a larger step that says itself (Discard all): no toast of its own. */
				readonly quiet?: boolean;
				/** What its toast is about: an undo's or redo's replaces the one before. */
				readonly kind?: string;
			} = {},
		): Promise<boolean> => {
			if (!record && latest.current.edit)
				await new Promise<void>((resolve) => idle.current.push(resolve));
			const { instances: now, view: shown, edit: running } = latest.current;
			if (running) {
				toast(
					"The last change is still being saved. Try again in a moment.",
					true,
				);
				return false;
			}
			if (now.state !== "ready" || !shown) {
				toast("The canvas is still loading. Try again in a moment.", true);
				return false;
			}
			const answers = answersOf(shown.bindings);
			const shownBindings = shown.bindings;
			const next = { ...answers, ...changes };
			if (clashes(next)) {
				const [name, resource] = Object.entries(changes)[0] ?? ["", ""];
				toast(
					bindRefusal(answers, name, resource)?.reason ??
						"A database answers one declared name.",
					true,
				);
				return false;
			}
			const previous = previousOf(answers, changes);
			setEdit({ changes });
			// The bindings sent whole: these, or, after someone else's save, theirs with this change.
			let databases = next;
			try {
				await announceEdit(project, environment, () =>
					revisions.write(
						(revision) =>
							registry.putBindings({
								project,
								environment,
								databases,
								revision,
							}),
						// Refused as stale: made again on the bindings as they are now, when each name
						// it changes is still answered as it was and nothing would answer two names.
						async () => {
							const fresh = answersOf(
								(await registry.environmentInstances({ project, environment }))
									.bindings,
							);
							const merged = { ...fresh, ...changes };
							if (
								Object.entries(previous).some(
									([declared, resource]) =>
										(fresh[declared] ?? declared) !== resource,
								) ||
								clashes(merged)
							)
								return false;
							databases = merged;
							return true;
						},
					),
				);
				setEdit({ changes, saved: true });
				const label = `bind ${describe(changes)}`;
				let shown: number | undefined;
				const entry = record
					? history.record({
							label,
							// Deleting either database drops this step: it could not be undone or done again.
							touches: [
								...new Set([
									...Object.values(changes),
									...Object.values(previous),
								]),
							],
							undo: () =>
								apply(previous, `Undid: ${sayBack(previous)}`, {
									record: false,
									kind: "history",
								}),
							redo: () =>
								apply(changes, `Redid: ${sayAgain(changes)}`, {
									record: false,
									kind: "history",
								}),
							onUndone: () => {
								if (shown !== undefined) dismiss(shown);
							},
						})
					: null;
				// "Applies on the next deploy" only while it does: not once a name is back as deployed.
				const pending = Object.entries(changes).some(
					([declared, resource]) =>
						shownBindings.find((b) => b.declared === declared)?.deployed !==
						resource,
				);
				if (!quiet)
					shown = toast(
						`${said ?? sayChanges(changes)}.${pending ? " Applies on the next deploy." : ""}`,
						false,
						entry === null
							? undefined
							: {
									label: "Undo",
									hint: UNDO_HINT,
									run: () => void history.undoEntry(entry),
								},
						kind,
					);
				reloadConfig();
				reload();
				window.dispatchEvent(new Event("telos:environments-changed"));
				return true;
			} catch (failure) {
				if (isUnauthorized(failure)) void signOut();
				setEdit(null);
				if (failure instanceof RevisionConflict)
					toast(
						"Someone else changed these bindings meanwhile, so this change was not saved.",
						true,
						reloadSettings,
					);
				else toast(plain(messageOf(failure)), true);
				reloadConfig();
				return false;
			}
		},
		[
			project,
			environment,
			revisions,
			reload,
			reloadConfig,
			reloadSettings,
			toast,
			dismiss,
			history,
			describe,
		],
	);

	return {
		/** The environment as it will be once the change on its way is saved. */
		view,
		/** A change is on its way: nothing else may change bindings until it lands. */
		busy: edit !== null,
		/** The declared names whose lines are being saved. */
		saving: useMemo(() => new Set(Object.keys(edit?.changes ?? {})), [edit]),
		apply,
	};
}
