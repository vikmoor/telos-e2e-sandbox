import { useCallback, useRef } from "react";
import { registry } from "~telos/browser";
import { isUnauthorized, messageOf, signOut } from "../../session.ts";
import { UNDO_HINT, useDismissToast, usePageToast } from "../../ui.tsx";
import type { Created, CreateRequest } from "../resources/AddDatabase.tsx";
import {
	beingCreated,
	beingDeleted,
	deleteQueued,
	isExternal,
	phaseOf,
	type Resource,
} from "../resources/status.ts";
import type { UndoHistory, Undone } from "./undo.ts";

/**
 * What adding a database is in the canvas's history: a step of its own,
 * undone and done again in order with every other.
 *
 * Undoing it takes the database back without asking for its name, since
 * it is seconds old and holds nothing: a create whose build has not begun
 * is cancelled; one under way is deleted as soon as it is created (the
 * delete waits behind it); one whose create failed is deleted. Once it has
 * been created it may hold data, so it is no longer undone: Undo says to
 * delete it from its menu, takes the step off the history, and undoes
 * nothing older in its place. Doing it again creates it with the same
 * choices, or, while its delete still waits, keeps it.
 *
 * Deleting a database (typed name, data gone) is never a step: it says it
 * cannot be undone, and the steps that involve that database leave the
 * history rather than failing later.
 */
export function useAddSteps({
	project,
	environment,
	history,
	changed,
	going,
	arriving,
	kept = () => undefined,
}: {
	readonly project: string;
	readonly environment: string;
	readonly history: Pick<UndoHistory, "record" | "undoEntry" | "forget">;
	/** Read the environment again; ask the worker to start when work was queued. */
	readonly changed: (queued: boolean) => void;
	/** The database `name` is going on purpose: an address naming it is no mistake. */
	readonly going: (name: string) => void;
	/** The database `name` was just asked for: an address naming it waits for its card. */
	readonly arriving: (name: string) => void;
	/** The database `name` is back (or still here) after an add done again: it is kept in view. */
	readonly kept?: (name: string) => void;
}) {
	const toast = usePageToast();
	const dismiss = useDismissToast();
	// Databases just added, and the toast that says they are being created: it gives way to the
	// failure if creating them fails.
	const creating = useRef(new Map<string, number>());

	/** The database as the server has it now, read fresh: what Undo and Redo decide by. */
	const current = useCallback(
		async (name: string) =>
			(
				await registry.environmentInstances({ project, environment })
			).resources.find((resource) => resource.name === name),
		[project, environment],
	);
	const failed = useCallback(
		(failure: unknown) => {
			if (isUnauthorized(failure)) void signOut();
			toast(messageOf(failure), true);
			return false as const;
		},
		[toast],
	);

	/** Take back a database just added, as Undo does. */
	const takeBack = useCallback(
		async (name: string): Promise<Undone> => {
			try {
				const resource = await current(name);
				const said = (words: string) =>
					toast(`Undid: add ${name}. ${words}`, false, undefined, "history");
				// Gone already, or going: nothing more to take back.
				if (!resource || beingDeleted(resource)) {
					said(
						resource ? `${name} is already being deleted.` : `${name} is gone.`,
					);
					return true;
				}
				const job = resource.job;
				if (beingCreated(resource) && job?.endable === "cancel") {
					going(name);
					await registry.failResourceJob({ project, id: job.id });
					said("It was cancelled before anything was built.");
					changed(true);
					return true;
				}
				if (beingCreated(resource) || phaseOf(resource).failed === "create") {
					// Seconds old, holding nothing: deleted without its name typed, once its create ends.
					going(name);
					await registry.deleteInstance({
						project,
						environment,
						kind: resource.kind,
						name,
						confirm: name,
					});
					said(
						beingCreated(resource)
							? `It is ${isExternal(resource) ? "removed" : "deleted"} as soon as it is created.`
							: `It is ${isExternal(resource) ? "removed" : "deleted"}.`,
					);
					changed(true);
					return true;
				}
				// Created: it may hold data now. Not undone, and nothing older is undone instead.
				toast(
					`${name} is created now and may hold data, so adding it cannot be undone. Delete it from its menu.`,
					false,
					undefined,
					"history",
				);
				return "spent";
			} catch (failure) {
				return failed(failure);
			}
		},
		[current, project, environment, toast, changed, going, failed],
	);

	/** Add a database again, as it was asked for, as Redo does. */
	const addAgain = useCallback(
		async (name: string, request: CreateRequest): Promise<boolean> => {
			try {
				const resource = await current(name);
				const said = (words: string) =>
					toast(`Redid: add ${name}. ${words}`, false, undefined, "history");
				// Its delete still waits behind its create: keep it.
				if (
					resource &&
					deleteQueued(resource) &&
					resource.next?.endable === "cancel"
				) {
					await registry.failResourceJob({ project, id: resource.next.id });
					said("Kept: its delete was cancelled.");
					changed(true);
					kept(name);
					return true;
				}
				if (resource && beingDeleted(resource)) {
					toast(
						`${name} is still being deleted. Add it again once it is gone.`,
						true,
					);
					return false;
				}
				if (resource) {
					said(`${name} is still here.`);
					kept(name);
					return true;
				}
				const { job } = await registry.createInstance(request);
				arriving(name);
				said(
					request.provider === "external"
						? "It is ready in a moment."
						: "Creating it again takes a minute or more.",
				);
				changed(job !== null);
				kept(name);
				return true;
			} catch (failure) {
				return failed(failure);
			}
		},
		[current, project, toast, changed, arriving, kept, failed],
	);

	/** A database was added from the Add form: a step of the history, said with Undo. */
	const added = useCallback(
		({ name, request, said }: Created) => {
			let shown: number | undefined;
			const entry = history.record({
				label: `add ${name}`,
				touches: [name],
				undo: () => takeBack(name),
				redo: () => addAgain(name, request),
				onUndone: () => {
					creating.current.delete(name);
					if (shown !== undefined) dismiss(shown);
				},
			});
			shown = toast(said, false, {
				label: "Undo",
				hint: UNDO_HINT,
				run: () => void history.undoEntry(entry),
			});
			creating.current.set(name, shown);
		},
		[history, takeBack, addAgain, toast, dismiss],
	);

	/**
	 * The environment as read now: a database just added whose create failed has its "Creating…"
	 * toast replaced by one saying so, with the way to its card; one created lets its toast be.
	 */
	const settle = useCallback(
		(resources: readonly Resource[], open: (name: string) => void) => {
			for (const [name, shown] of creating.current) {
				const resource = resources.find((r) => r.name === name);
				if (!resource) continue;
				const phase = phaseOf(resource);
				if (phase.failed === "create" || phase.failed === "connection") {
					creating.current.delete(name);
					dismiss(shown);
					toast(
						`${name} could not be ${phase.failed === "create" ? "created" : "added"}${phase.error ? `: ${phase.error}` : "."}`,
						true,
						{ label: `Open ${name}`, run: () => open(name) },
					);
				} else if (!phase.working) creating.current.delete(name);
			}
		},
		[toast, dismiss],
	);

	/** A database was asked to be deleted: no step undoes that, and none involving it stays. */
	const deleted = useCallback(
		(name: string) => {
			going(name);
			history.forget(name);
			creating.current.delete(name);
		},
		[history, going],
	);

	return { added, deleted, settle };
}
