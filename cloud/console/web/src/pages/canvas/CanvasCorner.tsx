import { type ReactNode, useEffect } from "react";
import { currentHash, replaceHash } from "../../router.ts";
import { NoResources } from "../resources/NoResources.tsx";
import { isAddShortcut } from "./AddMenu.tsx";
import { takeAdd } from "./selection.ts";
import { typing } from "./Surface.tsx";
import type { Loaded } from "../../ui.tsx";
import { listWords } from "./bindings.ts";
import { CornerNotice } from "./EnvironmentStatus.tsx";
import { CloseIcon } from "./icons.tsx";

type Check = { readonly name: string; readonly kind: string; readonly ok: boolean };

/**
 * The canvas's top-left corner: the page's summary, then one short line per
 * thing needing attention (a failing health check, something that could not
 * be read, the offer to copy another environment's databases), each with
 * the way to it.
 */
export function CanvasCorner({
	summary,
	notices,
	health,
	onCheckHealth,
	onHealthDetails,
	inventoryError,
	onReadAgain,
	copyFrom,
	onCopy,
	onDismissCopy,
}: {
	readonly summary: ReactNode;
	readonly notices: ReactNode;
	readonly health: Loaded<{ readonly checks: readonly Check[] }>;
	readonly onCheckHealth: () => void;
	/** Opens the environment's release, where health is said at length; none without one. */
	readonly onHealthDetails: (() => void) | undefined;
	/** Why the application could not be read, if it could not. */
	readonly inventoryError: string | null;
	readonly onReadAgain: () => void;
	/** The environments whose databases could be copied here, while that is offered. */
	readonly copyFrom: readonly string[] | null;
	readonly onCopy: () => void;
	readonly onDismissCopy: () => void;
}) {
	const failing = health.state === "ready" ? health.value.checks.filter((c) => !c.ok) : [];
	return (
		<div className="canvas-corner">
			{summary}
			<div className="canvas-corner-notices">
				{notices}
				{failing.length > 0 && (
					<CornerNotice tone="bad" title={failing.map((c) => c.name).join(", ")}>
						Health check failing: {listWords(failing.map((c) => c.name))}
						{onHealthDetails && (
							<>
								{" · "}
								<button type="button" className="link-button" onClick={onHealthDetails}>
									Details
								</button>
							</>
						)}
					</CornerNotice>
				)}
				{health.state === "error" && (
					<CornerNotice title={health.message}>
						Health checks unavailable ·{" "}
						<button type="button" className="link-button" onClick={onCheckHealth}>
							Retry
						</button>
					</CornerNotice>
				)}
				{inventoryError !== null && (
					<CornerNotice tone="bad" title={inventoryError}>
						The application could not be read ·{" "}
						<button type="button" className="link-button" onClick={onReadAgain}>
							Retry
						</button>
					</CornerNotice>
				)}
				{copyFrom && (
					<CornerNotice>
						No databases yet ·{" "}
						<button type="button" className="link-button" onClick={onCopy}>
							Copy {copyFrom.length === 1 ? `${copyFrom[0]}'s` : "another environment's"}
						</button>
						<button
							type="button"
							className="canvas-notice-dismiss"
							aria-label="Dismiss"
							onClick={onDismissCopy}
						>
							<CloseIcon />
						</button>
					</CornerNotice>
				)}
			</div>
		</div>
	);
}

/** Ctrl K (⌘ K) opens Add on a canvas that has shortcuts; a link may ask for it open (`?add=1`): once, dropped from the address. */
export function useAddShortcuts(
	shortcuts: boolean,
	embedded: boolean,
	setAddOpen: (open: boolean) => void,
) {
	useEffect(() => {
		if (!shortcuts) return;
		const onKey = (event: KeyboardEvent) => {
			if (!isAddShortcut(event) || typing(event)) return;
			event.preventDefault();
			setAddOpen(true);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [shortcuts, setAddOpen]);
	// A link can ask for the Add menu open (`?add=1`): open it once, and drop the asking from the address.
	useEffect(() => {
		const { add, rest } = takeAdd(currentHash());
		if (!add) return;
		replaceHash(rest);
		if (!embedded) setAddOpen(true);
	}, [embedded, setAddOpen]);
}

/** What an empty canvas says: a preview's waits on its deploy; an environment's offers Add and a copy. */
export function CanvasEmpty({
	project,
	environment,
	readOnly,
	hasRepository,
	sources,
	onAdd,
	onCopied,
}: {
	readonly project: string;
	readonly environment: string;
	readonly readOnly: boolean;
	readonly hasRepository: boolean;
	readonly sources: readonly string[];
	readonly onAdd: () => void;
	readonly onCopied: (queued: boolean) => void;
}) {
	return (
		<div className="canvas-empty">
			{readOnly ? (
				<>
					<h3>Nothing here yet</h3>
					<p>This preview gets its own copy of each database on its first deploy.</p>
				</>
			) : (
				<>
					<NoResources
						project={project}
						environment={environment}
						sources={sources}
						onAdd={onAdd}
						onCopied={onCopied}
					/>
					{hasRepository && (
						<p className="small muted">
							Runtimes and web apps appear once this branch's requirements are read.
						</p>
					)}
				</>
			)}
		</div>
	);
}
