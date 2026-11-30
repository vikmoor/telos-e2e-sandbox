import { useEffect, useRef } from "react";

/**
 * Keeping a page current without a reload, and without asking anything of
 * the server while nobody can see it: every look a page takes on its own (a
 * poll) waits while the tab is hidden, and the page looks again at once when
 * it is shown, focused, or back online. The console has no push: this is how
 * a change made elsewhere (another tab, the CLI, a teammate) arrives.
 */

/** Whether the page can be seen now. */
export const pageVisible = () =>
	typeof document === "undefined" || document.visibilityState !== "hidden";

/** Run `fn` now if the page can be seen, otherwise as soon as it can. Returns a cancel. */
export function onceVisible(fn: () => void): () => void {
	if (pageVisible()) {
		fn();
		return () => undefined;
	}
	const shown = () => {
		if (!pageVisible()) return;
		document.removeEventListener("visibilitychange", shown);
		fn();
	};
	document.addEventListener("visibilitychange", shown);
	return () => document.removeEventListener("visibilitychange", shown);
}

/** `setTimeout` that, when it fires on a hidden page, waits until the page is shown. Returns a cancel. */
export function visibleTimeout(fn: () => void, ms: number): () => void {
	let cancelInner: (() => void) | null = null;
	const timer = setTimeout(() => {
		cancelInner = onceVisible(fn);
	}, ms);
	return () => {
		clearTimeout(timer);
		cancelInner?.();
	};
}

/** How long two looks prompted by the page being shown (visible, focus, online all at once) are apart, at least. */
export const PROMPT_GAP_MS = 1000;

/**
 * Look again every `every` ms while the page is visible and `enabled`, and at
 * once when it is shown again, focused, or back online (those, a second
 * apart at most). Nothing is asked while it is hidden. `look` may change
 * between renders: the latest is called.
 */
export function useLive(
	look: () => void,
	{
		every,
		enabled = true,
	}: { readonly every: number; readonly enabled?: boolean },
) {
	const latest = useRef(look);
	latest.current = look;
	useEffect(() => {
		if (!enabled) return;
		let cancel: () => void = () => undefined;
		let last = Date.now();
		const run = () => {
			last = Date.now();
			latest.current();
			schedule();
		};
		const schedule = () => {
			cancel();
			cancel = visibleTimeout(run, every);
		};
		const prompted = () => {
			if (!pageVisible() || Date.now() - last < PROMPT_GAP_MS) return;
			run();
		};
		schedule();
		document.addEventListener("visibilitychange", prompted);
		window.addEventListener("focus", prompted);
		window.addEventListener("online", prompted);
		return () => {
			cancel();
			document.removeEventListener("visibilitychange", prompted);
			window.removeEventListener("focus", prompted);
			window.removeEventListener("online", prompted);
		};
	}, [every, enabled]);
}
