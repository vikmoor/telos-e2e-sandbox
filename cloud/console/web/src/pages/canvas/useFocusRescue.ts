import { type RefObject, useEffect, useRef } from "react";

/**
 * Focus never falls to the page from inside `ref`: when what had it goes (a button an action takes
 * away, a list item reverted, a form closed) or is disabled, focus moves to what `fallback` names
 * (the first that can take it), rather than to the page's body. A person who moves focus away
 * themselves (a click elsewhere, Tab out) is left alone.
 */
export function useFocusRescue(
	ref: RefObject<HTMLElement | null>,
	fallback: () => readonly (HTMLElement | null | undefined)[],
) {
	const latest = useRef(fallback);
	latest.current = fallback;
	// Whether focus was last inside, and not moved away on purpose since.
	const inside = useRef(false);
	useEffect(() => {
		const element = ref.current;
		if (!element) return;
		const onIn = () => {
			inside.current = true;
		};
		const onOut = (event: FocusEvent) => {
			const to = event.relatedTarget;
			if (to instanceof Node && element.contains(to)) return;
			// Into a dialog opened from here (Delete's confirm): it comes back here when that closes.
			if (to instanceof Element && to.closest("dialog")) return;
			const from = event.target;
			// Lost because it was disabled under it: that is a fall, even when it is enabled again by the
			// next frame (an action that turns its button off for a moment, then takes it away later).
			const disabled = from instanceof HTMLElement && from.matches(":disabled");
			// Moved away on purpose: what had it is still there and usable. Otherwise (taken away, or
			// disabled under it) the check below puts it back inside.
			requestAnimationFrame(() => {
				// Back inside by now (a dialog opening takes focus out and puts it back): nothing to do.
				if (element.contains(document.activeElement)) return;
				if (
					!disabled &&
					from instanceof HTMLElement &&
					from.isConnected &&
					!from.matches(":disabled")
				)
					inside.current = false;
				else rescue();
			});
		};
		element.addEventListener("focusin", onIn);
		element.addEventListener("focusout", onOut);
		return () => {
			element.removeEventListener("focusin", onIn);
			element.removeEventListener("focusout", onOut);
		};
	});
	const rescue = () => {
		if (!inside.current) return;
		const active = document.activeElement;
		if (active && active !== document.body) return;
		for (const candidate of latest.current())
			if (candidate?.isConnected && !candidate.matches(":disabled")) {
				candidate.focus({ preventScroll: true });
				if (document.activeElement === candidate) return;
			}
	};
	// An element taken away while focused says nothing (no focusout in every browser): after each
	// render, look once more.
	useEffect(() => {
		const frame = requestAnimationFrame(rescue);
		return () => cancelAnimationFrame(frame);
	});
}
