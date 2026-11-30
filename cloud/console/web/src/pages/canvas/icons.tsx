import type { ReactNode } from "react";
import type { Tone } from "../resources/status.ts";

/** Line icons for the canvas, drawn in the text colour. Decorative: their buttons carry the words. */
function Icon({
	children,
	size = 16,
}: {
	readonly children: ReactNode;
	readonly size?: number | undefined;
}) {
	return (
		<svg
			className="canvas-icon"
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.8"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			focusable="false"
		>
			{children}
		</svg>
	);
}

export const PlusIcon = () => (
	<Icon>
		<path d="M12 5v14M5 12h14" />
	</Icon>
);
export const MinusIcon = () => (
	<Icon>
		<path d="M5 12h14" />
	</Icon>
);
export const FitIcon = () => (
	<Icon>
		<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
	</Icon>
);
export const UndoIcon = () => (
	<Icon>
		<path d="M9 14 4 9l5-5" />
		<path d="M4 9h10a6 6 0 0 1 0 12h-3" />
	</Icon>
);
export const RedoIcon = () => (
	<Icon>
		<path d="m15 14 5-5-5-5" />
		<path d="M20 9H10a6 6 0 0 0 0 12h3" />
	</Icon>
);
export const GridIcon = () => (
	<Icon>
		<circle cx="6" cy="6" r="1" />
		<circle cx="12" cy="6" r="1" />
		<circle cx="18" cy="6" r="1" />
		<circle cx="6" cy="12" r="1" />
		<circle cx="12" cy="12" r="1" />
		<circle cx="18" cy="12" r="1" />
		<circle cx="6" cy="18" r="1" />
		<circle cx="12" cy="18" r="1" />
		<circle cx="18" cy="18" r="1" />
	</Icon>
);
export const LinksIcon = () => (
	<Icon>
		<circle cx="5" cy="6" r="2" />
		<circle cx="19" cy="18" r="2" />
		<path d="M7 6h5a3 3 0 0 1 3 3v6a3 3 0 0 0 3 3" />
	</Icon>
);
export const LayoutIcon = () => (
	<Icon>
		<rect x="3" y="4" width="7" height="6" rx="1.5" />
		<rect x="14" y="4" width="7" height="6" rx="1.5" />
		<rect x="14" y="14" width="7" height="6" rx="1.5" />
		<path d="M10 7h4M17.5 10v4" />
	</Icon>
);
export const ResetIcon = () => (
	<Icon>
		<path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
		<path d="M3 3v5h5" />
	</Icon>
);
export const MoreIcon = () => (
	<Icon>
		<circle cx="5" cy="12" r="1.2" />
		<circle cx="12" cy="12" r="1.2" />
		<circle cx="19" cy="12" r="1.2" />
	</Icon>
);
export const CloseIcon = () => (
	<Icon>
		<path d="M6 6l12 12M18 6 6 18" />
	</Icon>
);
export const DatabaseIcon = ({ size }: { readonly size?: number | undefined }) => (
	<Icon size={size}>
		<ellipse cx="12" cy="5.5" rx="7" ry="2.5" />
		<path d="M5 5.5v13c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-13" />
		<path d="M5 12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5" />
	</Icon>
);
export const SearchIcon = () => (
	<Icon>
		<circle cx="11" cy="11" r="6.5" />
		<path d="m20 20-4.2-4.2" />
	</Icon>
);
export const TrashIcon = () => (
	<Icon>
		<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />
	</Icon>
);
export const OpenIcon = () => (
	<Icon>
		<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
	</Icon>
);
export const CopyIcon = () => (
	<Icon>
		<rect x="8" y="8" width="12" height="12" rx="2" />
		<path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
	</Icon>
);
export const ServerIcon = () => (
	<Icon>
		<rect x="3" y="4" width="18" height="7" rx="1.5" />
		<rect x="3" y="13" width="18" height="7" rx="1.5" />
		<path d="M7 7.5h.01M7 16.5h.01" />
	</Icon>
);
export const PanelIcon = () => (
	<Icon>
		<rect x="3" y="4" width="18" height="16" rx="2" />
		<path d="M14 4v16" />
	</Icon>
);

/** How a status reads at a glance, beside its words: a tick, a warning, a cross, work in flight, or a plain dot. */
export function StatusIcon({ tone, working }: { readonly tone: Tone; readonly working?: boolean }) {
	if (working)
		return (
			<span className={`canvas-status-icon working ${tone ?? ""}`} aria-hidden="true">
				<Icon size={14}>
					<path d="M21 12a9 9 0 1 1-6.2-8.6" />
				</Icon>
			</span>
		);
	return (
		<span className={`canvas-status-icon ${tone ?? ""}`} aria-hidden="true">
			{tone === "ok" ? (
				<Icon size={14}>
					<circle cx="12" cy="12" r="9" />
					<path d="m8 12 3 3 5-6" />
				</Icon>
			) : tone === "bad" ? (
				<Icon size={14}>
					<circle cx="12" cy="12" r="9" />
					<path d="m9 9 6 6M15 9l-6 6" />
				</Icon>
			) : tone === "warn" ? (
				<Icon size={14}>
					<path d="M12 3 2 20h20L12 3z" />
					<path d="M12 10v4M12 17h.01" />
				</Icon>
			) : (
				<Icon size={14}>
					<circle cx="12" cy="12" r="3.5" fill="currentColor" stroke="none" />
				</Icon>
			)}
		</span>
	);
}
