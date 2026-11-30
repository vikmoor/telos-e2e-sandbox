import { useCallback, useMemo, useRef, useState } from "react";

/**
 * What undoing a step came to: done (true), not done and left as it was
 * (false: refused, or another change still being saved), or `"spent"`: it
 * can no longer be undone at all (a database added has finished being
 * created, and may hold data), so it leaves the history, and nothing older
 * is undone in its place.
 */
export type Undone = boolean | "spent";

/**
 * One thing done on the canvas that can be undone and done again: a card
 * moved, which database answers a name changed, what a service runs on,
 * or a database added. Each way back runs the same path the doing took (a
 * binding is saved again, through the same one-at-a-time save), and says
 * whether it went through: one that did not leaves the history as it was.
 */
export type UndoEntry = {
	readonly id: number;
	/** What it was, as the Undo button says it: "move", "bind worker → Archive", "add Temp". */
	readonly label: string;
	readonly undo: () => Undone | Promise<Undone>;
	readonly redo: () => boolean | Promise<boolean>;
	/** Told when it is undone, by whichever way, or spent: what offered to undo it (a toast) stops offering. */
	readonly onUndone?: () => void;
	/**
	 * The databases it involves, by name: a binding's old and new answers, a
	 * database added. Deleting one drops every step that involves it, and
	 * undoing one out of turn first undoes the later steps that involve what
	 * it does (a bind to a database added, before the add).
	 */
	readonly touches?: readonly string[];
};

export type History = {
	readonly past: readonly UndoEntry[];
	readonly future: readonly UndoEntry[];
};

/** How many presses of Undo or Redo may wait for the one being saved. */
const MAX_WAITING = 8;

/** How far back the canvas remembers. */
export const DEPTH = 50;

export const EMPTY_HISTORY: History = { past: [], future: [] };

/** Something new was done: it can be undone, and nothing undone before can be done again. */
export const pushed = (history: History, entry: UndoEntry): History => ({
	past: [...history.past.slice(-(DEPTH - 1)), entry],
	future: [],
});

/** `entry`, the newest, was undone: it can be done again. */
export const undone = (history: History, entry: UndoEntry): History => ({
	past: history.past.filter((e) => e.id !== entry.id),
	future: [entry, ...history.future],
});

/** `entry`, the next to do again, was done again. */
export const redone = (history: History, entry: UndoEntry): History => ({
	past: [...history.past, entry],
	future: history.future.filter((e) => e.id !== entry.id),
});

/**
 * `entry` was undone out of turn (from the toast that announced it, after
 * something else was done): it leaves the history, and what was undone
 * before can no longer be done again on top of it.
 */
export const dropped = (history: History, entry: UndoEntry): History => ({
	past: history.past.filter((e) => e.id !== entry.id),
	future: [],
});

/** `entry` can no longer be undone: it leaves the history, and what could be done again stays. */
export const spent = (history: History, entry: UndoEntry): History => ({
	past: history.past.filter((e) => e.id !== entry.id),
	future: history.future,
});

/** The database `name` was deleted, which cannot be undone: every step involving it goes, done or undone. */
export const forgotten = (history: History, name: string): History => ({
	past: history.past.filter((e) => !e.touches?.includes(name)),
	future: history.future.filter((e) => !e.touches?.includes(name)),
});

/** The steps done after `entry` that involve a database it involves, newest first: undone before it. */
export const laterTouching = (
	history: History,
	entry: UndoEntry,
): UndoEntry[] => {
	const at = history.past.findIndex((e) => e.id === entry.id);
	if (at < 0 || !entry.touches?.length) return [];
	return history.past
		.slice(at + 1)
		.filter((e) => e.touches?.some((name) => entry.touches?.includes(name)))
		.reverse();
};

/** The canvas's one history: moves and binding changes alike, undone and done again in order. */
export function useUndoHistory() {
	const [history, setHistory] = useState<History>(EMPTY_HISTORY);
	const latest = useRef(history);
	latest.current = history;
	const next = useRef(0);
	// One step at a time: a binding's way back takes a moment to save. Presses made meanwhile
	// wait their turn, in order, rather than being lost; a few at most.
	const [stepping, setStepping] = useState(false);
	const queue = useRef<Promise<unknown>>(Promise.resolve());
	const waiting = useRef(0);

	const record = useCallback((entry: Omit<UndoEntry, "id">): number => {
		const id = ++next.current;
		const full = { ...entry, id };
		latest.current = pushed(latest.current, full);
		setHistory(latest.current);
		return id;
	}, []);

	const step = useCallback(
		(
			pick: () => UndoEntry | undefined,
			run: (entry: UndoEntry) => Undone | Promise<Undone>,
			after: (history: History, entry: UndoEntry) => History,
		): Promise<boolean> => {
			if (waiting.current >= MAX_WAITING) return Promise.resolve(false);
			waiting.current++;
			setStepping(true);
			const turn = queue.current.then(async () => {
				// Chosen when its turn comes: what the steps before it left.
				const entry = pick();
				if (!entry) return false;
				const ok = await run(entry);
				if (ok === "spent") {
					// It can no longer be undone: it goes, and nothing older is undone instead.
					latest.current = spent(latest.current, entry);
					setHistory(latest.current);
					entry.onUndone?.();
					return false;
				}
				if (ok) {
					latest.current = after(latest.current, entry);
					setHistory(latest.current);
					if (after !== redone) entry.onUndone?.();
				}
				return ok;
			});
			const settled = turn.catch(() => false);
			queue.current = settled;
			void settled.then(() => {
				waiting.current--;
				if (waiting.current === 0) setStepping(false);
			});
			return settled;
		},
		[],
	);
	const undo = useCallback(
		() =>
			step(
				() => latest.current.past.at(-1),
				(e) => e.undo(),
				undone,
			),
		[step],
	);
	const redo = useCallback(
		() =>
			step(
				() => latest.current.future[0],
				(e) => e.redo(),
				redone,
			),
		[step],
	);
	/**
	 * Undo the entry `id` names: in turn when it is the newest, otherwise out
	 * of turn, after undoing, newest first, the later steps that involve a
	 * database it involves (a bind to a database added, before the add).
	 */
	const undoEntry = useCallback(
		async (id: number) => {
			const one = (target: number) =>
				step(
					() => latest.current.past.find((e) => e.id === target),
					(e) => e.undo(),
					(history, entry) =>
						history.past.at(-1)?.id === entry.id
							? undone(history, entry)
							: dropped(history, entry),
				);
			const entry = latest.current.past.find((e) => e.id === id);
			if (!entry) return false;
			for (const later of laterTouching(latest.current, entry))
				if (!(await one(later.id))) return false;
			return one(id);
		},
		[step],
	);
	/** The database `name` was deleted: the steps involving it can no longer be undone or done again. */
	const forget = useCallback((name: string) => {
		const before = latest.current;
		latest.current = forgotten(before, name);
		if (
			latest.current.past.length === before.past.length &&
			latest.current.future.length === before.future.length
		)
			return;
		for (const entry of before.past)
			if (!latest.current.past.includes(entry)) entry.onUndone?.();
		setHistory(latest.current);
	}, []);
	/** Whether the entry `id` names can still be undone. */
	const undoable = useCallback(
		(id: number) => latest.current.past.some((e) => e.id === id),
		[],
	);
	return useMemo(
		() => ({
			record,
			undo,
			redo,
			undoEntry,
			undoable,
			forget,
			/** What Undo and Redo would do, for their labels; null when there is nothing. */
			undoLabel: history.past.at(-1)?.label ?? null,
			redoLabel: history.future[0]?.label ?? null,
			stepping,
		}),
		[record, undo, redo, undoEntry, undoable, forget, history, stepping],
	);
}

export type UndoHistory = ReturnType<typeof useUndoHistory>;
