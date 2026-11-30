import { useStore } from "@xyflow/react";
import { type ReactNode, useState } from "react";
import {
	FitIcon,
	GridIcon,
	LayoutIcon,
	LinksIcon,
	MinusIcon,
	PlusIcon,
	RedoIcon,
	ResetIcon,
	UndoIcon,
} from "./icons.tsx";
import { MAC, TOUCH_ONLY } from "../../ui.tsx";
import { Menu } from "./Menu.tsx";
import { ZOOM, ZOOM_STEP } from "./layout.ts";

// No keys to tell of on a touch screen.
const undoKeys = TOUCH_ONLY ? "" : MAC ? " (⌘Z)" : " (Ctrl+Z)";
const redoKeys = TOUCH_ONLY ? "" : MAC ? " (⇧⌘Z)" : " (Ctrl+Shift+Z)";

function ControlButton({
	label,
	onClick,
	disabled,
	children,
	className,
	...rest
}: {
	/** More classes: `canvas-zoom-step` for + and −, which a phone leaves to a pinch. */
	readonly className?: string;
	readonly label: string;
	readonly onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
	readonly disabled?: boolean;
	readonly children: ReactNode;
} & Pick<React.ButtonHTMLAttributes<HTMLButtonElement>, "aria-haspopup" | "aria-expanded">) {
	return (
		<button
			type="button"
			className={className ? `canvas-icon-button ${className}` : "canvas-icon-button"}
			aria-label={label}
			title={label}
			disabled={disabled}
			onClick={onClick}
			{...rest}
		>
			{children}
		</button>
	);
}

/** The canvas's control stack, bottom left: layout, zoom, fit, undo and redo of moves. */
export function Controls({
	hideLinks,
	onHideLinks,
	onAutoLayout,
	onReset,
	onUndo,
	onRedo,
	undoLabel,
	redoLabel,
	stepping,
	onFit,
	onZoom,
}: {
	readonly hideLinks: boolean;
	readonly onHideLinks: (hide: boolean) => void;
	readonly onAutoLayout: () => void;
	readonly onReset: () => void;
	readonly onUndo: () => void;
	readonly onRedo: () => void;
	/** What Undo would undo ("move", "bind worker → Archive"), or null when nothing. */
	readonly undoLabel: string | null;
	readonly redoLabel: string | null;
	/** An undo or redo is being saved. */
	readonly stepping: boolean;
	readonly onFit: () => void;
	/** Zoom in or out by hand, by this much: each press counts. */
	readonly onZoom: (factor: number) => void;
}) {
	const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
	// Zooming stops at its limits, and its buttons say so.
	const zoom = useStore((state) => state.transform[2]);
	return (
		<div className="canvas-controls" role="toolbar" aria-label="Canvas controls">
			<div className="canvas-control-group">
				<ControlButton
					label="Layout"
					aria-haspopup="menu"
					aria-expanded={menu !== null}
					onClick={(event) => {
						const box = event.currentTarget.getBoundingClientRect();
						// Beside the stack, or above it when the stack is a row along the bottom (a phone's).
						setMenu(
							window.innerWidth < 650
								? { x: box.left, y: box.top - 136 }
								: { x: box.right + 8, y: box.top },
						);
					}}
				>
					<GridIcon />
				</ControlButton>
			</div>
			<div className="canvas-control-group">
				<ControlButton
					className="canvas-zoom-step"
					label="Zoom in"
					disabled={zoom >= ZOOM.max - 0.001}
					onClick={() => onZoom(ZOOM_STEP)}
				>
					<PlusIcon />
				</ControlButton>
				<ControlButton
					className="canvas-zoom-step"
					label="Zoom out"
					disabled={zoom <= ZOOM.min + 0.001}
					onClick={() => onZoom(1 / ZOOM_STEP)}
				>
					<MinusIcon />
				</ControlButton>
				<ControlButton
					label="Fit to view"
					onClick={onFit}
				>
					<FitIcon />
				</ControlButton>
			</div>
			<div className="canvas-control-group">
				<ControlButton
					label={undoLabel ? `Undo ${undoLabel}${undoKeys}` : `Undo${undoKeys}`}
					disabled={!undoLabel || stepping}
					onClick={onUndo}
				>
					<UndoIcon />
				</ControlButton>
				<ControlButton
					label={redoLabel ? `Redo ${redoLabel}${redoKeys}` : `Redo${redoKeys}`}
					disabled={!redoLabel || stepping}
					onClick={onRedo}
				>
					<RedoIcon />
				</ControlButton>
			</div>
			{menu && (
				<Menu
					label="Layout"
					at={menu}
					onClose={() => setMenu(null)}
					items={[
						{
							key: "links",
							label: hideLinks ? "Show connections" : "Hide connections",
							icon: <LinksIcon />,
							onSelect: () => onHideLinks(!hideLinks),
						},
						{
							key: "auto",
							label: "Auto layout",
							icon: <LayoutIcon />,
							onSelect: onAutoLayout,
						},
						{
							key: "reset",
							label: "Reset canvas",
							icon: <ResetIcon />,
							onSelect: onReset,
						},
					]}
				/>
			)}
		</div>
	);
}
