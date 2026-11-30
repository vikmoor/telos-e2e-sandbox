import { type ReactNode, useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";

export type MenuItem = {
	readonly key: string;
	readonly label: string;
	/** A second, quieter line: what it is now, or why it cannot be chosen. */
	readonly detail?: string | undefined;
	readonly icon?: ReactNode;
	readonly tone?: "danger";
	/** Shown but not chosen: something refuses it, and `detail` says why. */
	readonly disabled?: boolean;
	/** Can be chosen, but `detail` warns of what follows. */
	readonly warning?: boolean;
	readonly onSelect: () => void;
};

/** While `active`, close when a press lands outside `ref`, or on Escape, which goes no further. */
export function useDismiss(
	ref: React.RefObject<HTMLElement | null>,
	onClose: () => void,
	active = true,
) {
	useEffect(() => {
		if (!active) return;
		const outside = (event: PointerEvent) => {
			if (event.target instanceof Node && !ref.current?.contains(event.target))
				onClose();
		};
		document.addEventListener("pointerdown", outside, true);
		return () => document.removeEventListener("pointerdown", outside, true);
	}, [ref, onClose, active]);
	return (event: React.KeyboardEvent) => {
		if (event.key !== "Escape") return;
		event.preventDefault();
		event.stopPropagation();
		onClose();
	};
}

/**
 * A menu of actions at a point on the screen: the first item takes focus,
 * arrow keys move, and choosing or dismissing it gives focus back to what
 * had it.
 */
export function Menu({
	label,
	at,
	items,
	onClose,
}: {
	readonly label: string;
	readonly at: { readonly x: number; readonly y: number };
	readonly items: readonly MenuItem[];
	readonly onClose: () => void;
}) {
	const ref = useRef<HTMLDivElement>(null);
	const ids = useId();
	const onKey = useDismiss(ref, onClose);
	useEffect(() => {
		const trigger = document.activeElement;
		// The first that can be chosen; a refused one is still reached with the arrows, and says why.
		(
			ref.current?.querySelector<HTMLButtonElement>('button:not([aria-disabled="true"])') ??
			ref.current?.querySelector<HTMLButtonElement>("button")
		)?.focus();
		return () => {
			const canvas = () => document.querySelector<HTMLElement>(".canvas");
			const back =
				trigger instanceof HTMLElement && trigger.isConnected && trigger !== document.body ? trigger : null;
			// Opened from nothing in particular (a right-click on the canvas): the canvas, never the page.
			if (back) back.focus();
			else canvas()?.focus({ preventScroll: true });
			// What opened it may go a moment after (its card deleted elsewhere): then the canvas too.
			setTimeout(() => {
				if (!document.activeElement || document.activeElement === document.body)
					canvas()?.focus({ preventScroll: true });
			}, 150);
		};

	}, []);
	// Keep it on screen near the bottom and right edges.
	const style = {
		left: Math.min(at.x, window.innerWidth - 220),
		top: Math.min(at.y, window.innerHeight - 48 * items.length - 16),
	};
	// Over everything, wherever it was opened from (a drawer, a card), so nothing clips it.
	return createPortal(
		<div
			ref={ref}
			className="canvas-menu"
			role="menu"
			aria-label={label}
			style={style}
			onKeyDown={(event) => {
				onKey(event);
				const buttons = [
					...(ref.current?.querySelectorAll<HTMLButtonElement>("button") ?? []),
				];
				const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
				const step =
					event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
				if (step) {
					event.preventDefault();
					buttons[(index + step + buttons.length) % buttons.length]?.focus();
				}
				if (event.key === "Tab") onClose();
			}}
		>
			{items.map((item) => {
				const reason = item.detail ? `${ids}-${item.key}` : undefined;
				return (
					<button
						key={item.key}
						type="button"
						role="menuitem"
						className={item.tone === "danger" ? "danger" : undefined}
						data-warning={item.warning || undefined}
						// Not natively disabled: it stays reachable, and its reason is read with it.
						aria-disabled={item.disabled || undefined}
						aria-describedby={reason}
						onClick={() => {
							if (item.disabled) return;
							onClose();
							item.onSelect();
						}}
					>
						{item.icon}
						{item.detail ? (
							<span className="canvas-menu-text">
								<span>{item.label}</span>
								<span id={reason} className="canvas-menu-detail">
									{item.warning && <span aria-hidden="true">⚠ </span>}
									{item.detail}
								</span>
							</span>
						) : (
							item.label
						)}
					</button>
				);
			})}
		</div>,
		document.body,
	);
}
