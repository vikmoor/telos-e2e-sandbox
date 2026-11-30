import {
	createContext,
	type ReactNode,
	useContext,
	useEffect,
	useId,
	useRef,
} from "react";
import { Button } from "../../ui.tsx";
import { Dialog } from "../../Dialog.tsx";
import { CloseIcon } from "./icons.tsx";
import { useFocusRescue } from "./useFocusRescue.ts";

export type DrawerTab = {
	readonly key: string;
	readonly label: string;
	readonly content: ReactNode;
};

/** Saves a form's changes: whether they were saved. */
export type SaveEdits = () => Promise<boolean>;

/** Where a form in a drawer says it holds changes not yet saved, so closing, leaving, or deploying asks first. */
export const DrawerEdits = createContext<
	(key: string, dirty: boolean, save?: SaveEdits) => void
>(() => undefined);

/** Say, while `dirty`, that this form's changes would be lost if the drawer closed, and how to save them. */
export function useDrawerEdits(dirty: boolean, save?: SaveEdits) {
	const report = useContext(DrawerEdits);
	const key = useId();
	const latest = useRef(save);
	latest.current = save;
	useEffect(() => {
		report(key, dirty, () => latest.current?.() ?? Promise.resolve(false));
		return () => report(key, false);
	}, [report, key, dirty]);
}

/** Asked before a drawer with unsaved changes closes or shows something else: the console's own discard prompt. */
export function DiscardChanges({
	onKeep,
	onDiscard,
}: {
	readonly onKeep: () => void;
	readonly onDiscard: () => void;
}) {
	return (
		<Dialog
			title="Discard changes?"
			subtitle="Your unsaved changes will be lost."
			busy={false}
			dirty={false}
			onClose={onKeep}
		>
			{(requestClose) => (
				<div className="integration-modal-body">
					<div className="integration-footer">
						<Button data-autofocus onClick={requestClose}>
							Keep editing
						</Button>
						<Button tone="danger" onClick={onDiscard}>
							Discard changes
						</Button>
					</div>
				</div>
			)}
		</Dialog>
	);
}

/** Whether a key press lands in something that takes typing. */
export const editable = (target: EventTarget | null) =>
	target instanceof Element &&
	target.closest("input, textarea, select, [contenteditable]") !== null;

/**
 * The panel a card opens over the right of the canvas. It is not modal: the
 * canvas stays usable beside it, so it takes focus when it opens (or shows
 * another card) and gives it back when it closes. Escape closes it unless a
 * dialog of its own is open, or a form in it holds unsaved changes and the
 * key was pressed in one of its fields.
 */
export function Drawer({
	id,
	card,
	icon,
	title,
	subtitle,
	tabs,
	view,
	dirty,
	onView,
	onClose,
	onUnknownView,
}: {
	readonly id: string;
	/** The card shown; focus moves to the title whenever it changes, and its body starts afresh. */
	readonly card: string;
	readonly icon: ReactNode;
	readonly title: string;
	readonly subtitle: ReactNode;
	readonly tabs: readonly DrawerTab[];
	readonly view: string | undefined;
	/** Whether a form in it holds unsaved changes. */
	readonly dirty: () => boolean;
	readonly onView: (view: string) => void;
	readonly onClose: () => void;
	/** The address names a tab it does not have (a link gone stale): the first is shown, and this drops it. */
	readonly onUnknownView?: (() => void) | undefined;
}) {
	const heading = useRef<HTMLHeadingElement>(null);
	const panel = useRef<HTMLElement>(null);
	// An action in it that takes its own button away (Keep it, Cancel creation, Retry, Revert) leaves
	// focus in the drawer, on its title, rather than on the page.
	useFocusRescue(panel, () => [heading.current]);
	const tabIds = useId();
	useEffect(() => {
		heading.current?.focus();
	}, [card]);
	const active = tabs.find((tab) => tab.key === view) ?? tabs[0];
	const unknown = view !== undefined && !tabs.some((tab) => tab.key === view);
	const latestUnknown = useRef(onUnknownView);
	latestUnknown.current = onUnknownView;
	useEffect(() => {
		if (unknown) latestUnknown.current?.();
	}, [unknown]);
	const tabList = useRef<HTMLDivElement>(null);
	// Arrow keys move between tabs, Home and End to the first and last, as tabs do everywhere else.
	const onTabKey = (event: React.KeyboardEvent) => {
		const index = tabs.findIndex((tab) => tab.key === active?.key);
		const target =
			event.key === "ArrowRight"
				? (index + 1) % tabs.length
				: event.key === "ArrowLeft"
					? (index - 1 + tabs.length) % tabs.length
					: event.key === "Home"
						? 0
						: event.key === "End"
							? tabs.length - 1
							: null;
		if (target === null) return;
		event.preventDefault();
		const next = tabs[target];
		if (!next) return;
		onView(next.key);
		tabList.current
			?.querySelector<HTMLButtonElement>(`[data-tab="${next.key}"]`)
			?.focus();
	};
	return (
		<aside
			ref={panel}
			id={id}
			className="canvas-drawer"
			role="dialog"
			aria-modal="false"
			aria-labelledby={`${id}-title`}
			onKeyDown={(event) => {
				if (
					event.key !== "Escape" ||
					event.defaultPrevented ||
					(event.target instanceof Element && event.target.closest("dialog"))
				)
					return;
				event.preventDefault();
				// Escape in a field of a form with changes is not a request to throw them away.
				if (dirty() && editable(event.target)) return;
				onClose();
			}}
		>
			<header className="canvas-drawer-head">
				<span className="canvas-drawer-icon">{icon}</span>
				<div>
					<h2 id={`${id}-title`} ref={heading} tabIndex={-1}>
						{title}
					</h2>
					<p className="small muted">{subtitle}</p>
				</div>
				<button
					type="button"
					className="canvas-icon-button"
					aria-label={`Close ${title}`}
					title="Close (Esc)"
					onClick={onClose}
				>
					<CloseIcon />
				</button>
			</header>
			{tabs.length > 1 && (
				<div
					ref={tabList}
					className="canvas-drawer-tabs"
					role="tablist"
					aria-label={`${title} sections`}
					onKeyDown={onTabKey}
				>
					{tabs.map((tab) => (
						<button
							key={tab.key}
							type="button"
							role="tab"
							data-tab={tab.key}
							id={`${tabIds}-${tab.key}`}
							aria-selected={tab === active}
							aria-controls={`${tabIds}-panel`}
							tabIndex={tab === active ? 0 : -1}
							onClick={() => onView(tab.key)}
						>
							{tab.label}
						</button>
					))}
				</div>
			)}
			<div
				// Another card's drawer starts afresh: nothing armed or typed carries over.
				key={card}
				className="canvas-drawer-body"
				id={`${tabIds}-panel`}
				role={tabs.length > 1 ? "tabpanel" : undefined}
				aria-labelledby={active && tabs.length > 1 ? `${tabIds}-${active.key}` : undefined}
			>
				{active?.content}
			</div>
		</aside>
	);
}
