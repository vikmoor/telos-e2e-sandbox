import { useCallback } from "react";
import {
	consoleHistory,
	currentHash,
	replaceHash,
	useConsoleHash,
} from "../../router.ts";
import {
	historyMove,
	openedState,
	type Selection,
	selectionOf,
	withSelection,
} from "./selection.ts";

/**
 * Opening a card adds a history entry, so Back closes it. Closing goes back
 * over that entry or replaces the URL when the card was opened by a link.
 */
export function useSelection() {
	const hash = useConsoleHash();
	const select = useCallback((next: Selection | null) => {
		const browser = consoleHistory();
		const current = currentHash();
		const target = withSelection(current, next);
		const move = historyMove(
			selectionOf(current),
			next,
			browser.location.state,
		);
		// The caller handles dirty drawer changes before changing selection.
		if (move === "back") browser.back({ ignoreBlocker: true });
		else if (move === "push")
			browser.push(target.slice(1), openedState(browser.location.state), {
				ignoreBlocker: true,
			});
		else replaceHash(target);
	}, []);
	const forget = useCallback(
		() => replaceHash(withSelection(currentHash(), null)),
		[],
	);
	return [selectionOf(hash), select, forget] as const;
}
