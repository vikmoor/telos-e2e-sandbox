import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { CopyIcon, DatabaseIcon, PlusIcon, SearchIcon } from "./icons.tsx";
import { MAC, TOUCH_ONLY } from "../../ui.tsx";
import { useDismiss } from "./Menu.tsx";

/** Something the Add menu can create. Only databases today; the menu is a list so others can join it. */
export type Addable = {
	readonly key: string;
	readonly label: string;
	readonly description: string;
	readonly icon: ReactNode;
	/** More words it is found by. */
	readonly keywords: string;
	/** A shortcut to a common case, listed above the kinds. */
	readonly suggested?: boolean;
};

export const ADDABLE: readonly Addable[] = [
	{
		key: "database",
		label: "Database",
		description: "Postgres on Neon or AWS, or one you already run",
		icon: <DatabaseIcon />,
		keywords: "postgres neon rds aws external sql resource",
	},
];

/** A database for a name the application declares and nothing here answers: added in one step. */
export const suggestedDatabase = (name: string): Addable => ({
	key: `name:${name}`,
	label: name,
	description: "Declared by the application, no database yet",
	icon: <DatabaseIcon />,
	keywords: "database postgres declared missing",
	suggested: true,
});

/** Taking the databases another environment has, each created empty here. */
export const COPY_DATABASES: Addable = {
	key: "copy",
	label: "Copy databases from another environment",
	description: "The same set, each created empty here",
	icon: <CopyIcon />,
	keywords: "copy clone duplicate environment resources",
};

const mac = MAC;
/** The shortcut that opens the menu, as this keyboard writes it. */
export const ADD_SHORTCUT = mac ? "⌘ K" : "Ctrl K";
export const isAddShortcut = (event: KeyboardEvent) =>
	event.key.toLowerCase() === "k" &&
	(mac ? event.metaKey : event.ctrlKey) &&
	!event.altKey &&
	!event.shiftKey;

/** The canvas's Add button and the searchable menu of what can be created. */
export function AddMenu({
	open,
	onOpenChange,
	items,
	onChoose,
	disabledReason,
	shortcut,
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	/** What can be added here: suggestions first, then the kinds. */
	readonly items: readonly Addable[];
	readonly onChoose: (key: string) => void;
	/** Why nothing can be added here, shown instead of the list. */
	readonly disabledReason?: ReactNode;
	/** Whether the keyboard shortcut works here, so the button shows it. */
	readonly shortcut: boolean;
}) {
	const [query, setQuery] = useState("");
	const [active, setActive] = useState(0);
	const ref = useRef<HTMLDivElement>(null);
	const button = useRef<HTMLButtonElement>(null);
	const note = useRef<HTMLDivElement>(null);
	const listId = useId();
	const close = () => {
		onOpenChange(false);
		button.current?.focus();
	};
	const onKey = useDismiss(ref, () => onOpenChange(false), open);
	useEffect(() => {
		if (!open) {
			setQuery("");
			setActive(0);
		} else if (disabledReason) note.current?.focus();
	}, [open, disabledReason]);
	const words = query.trim().toLowerCase();
	const shown = items.filter((item) =>
		`${item.label} ${item.description} ${item.keywords}`.toLowerCase().includes(words),
	);
	const choose = (item: Addable | undefined) => {
		if (!item) return;
		onOpenChange(false);
		onChoose(item.key);
	};
	const firstKind = shown.findIndex((item) => !item.suggested);
	return (
		<div
			ref={ref}
			className="canvas-add"
			onKeyDown={(event) => {
				if (event.key === "Escape" && open) {
					onKey(event);
					button.current?.focus();
				}
			}}
		>
			<button
				ref={button}
				type="button"
				className="btn canvas-add-button"
				aria-expanded={open}
				aria-haspopup="dialog"
				aria-keyshortcuts={shortcut ? (mac ? "Meta+K" : "Control+K") : undefined}
				onClick={() => (open ? close() : onOpenChange(true))}
			>
				<PlusIcon />
				Add
				{shortcut && !TOUCH_ONLY && <kbd>{ADD_SHORTCUT}</kbd>}
			</button>
			{open && (
				<div className="canvas-add-panel" role="dialog" aria-label="Add to this environment">
					{disabledReason ? (
						<div ref={note} tabIndex={-1} className="small canvas-add-note canvas-add-reason">
							{disabledReason}
						</div>
					) : (
						<>
							<label className="canvas-add-search">
								<SearchIcon />
								<input
									autoFocus
									role="combobox"
									aria-label="What do you want to add?"
									aria-expanded="true"
									aria-controls={listId}
									aria-activedescendant={
										shown[active] ? `${listId}-${shown[active].key}` : undefined
									}
									placeholder="What do you want to add?"
									value={query}
									onChange={(event) => {
										setQuery(event.target.value);
										setActive(0);
									}}
									onKeyDown={(event) => {
										if (event.key === "ArrowDown" || event.key === "ArrowUp") {
											event.preventDefault();
											const step = event.key === "ArrowDown" ? 1 : -1;
											setActive((at) => (at + step + shown.length) % Math.max(shown.length, 1));
										}
										if (event.key === "Enter") {
											event.preventDefault();
											choose(shown[active]);
										}
									}}
								/>
							</label>
							<ul id={listId} role="listbox" aria-label="Things to add" className="canvas-add-list">
								{shown.map((item, index) => (
									<li
										key={item.key}
										id={`${listId}-${item.key}`}
										role="option"
										aria-selected={index === active}
										data-active={index === active || undefined}
										data-suggested={item.suggested || undefined}
										data-divider={(index === firstKind && index > 0) || undefined}
										onPointerEnter={() => setActive(index)}
										onClick={() => choose(item)}
									>
										<span className="canvas-add-icon">{item.icon}</span>
										<span>
											<strong>{item.suggested ? `Add database ${item.label}` : item.label}</strong>
											<span className="small muted">{item.description}</span>
										</span>
									</li>
								))}
								{shown.length === 0 && (
									<li className="small muted canvas-add-note" role="presentation">
										Nothing matches “{query}”.
									</li>
								)}
							</ul>
							<p className="small muted canvas-add-note">
								Runtimes and web apps come from your code: declare them, and they
								appear here once this branch's requirements are read.
							</p>
						</>
					)}
				</div>
			)}
		</div>
	);
}
