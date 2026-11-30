import { useCallback, useId, useRef, useState } from "react";
import { Button } from "../../ui.tsx";
import type { Issue } from "./blockers.ts";
import { CloseIcon } from "./icons.tsx";
import { useDismiss } from "./Menu.tsx";
import { useFocusRescue } from "./useFocusRescue.ts";
import type { PendingItem } from "./pending.ts";

/** What the deploy action looks like where the canvas can offer it: an environment's, never a preview's. */
export type DeployAction = {
	readonly run: () => void;
	readonly busy: boolean;
	/** Why it cannot deploy now, in a few words, if it cannot. */
	readonly blocked: string | null;
	/** Readiness is being read again after an edit: nothing is concluded yet. */
	readonly checking?: boolean;
	/** A deploy of the environment is queued or running: Deploy waits for it, and links to it. */
	readonly inFlight?: { readonly label: string; readonly href: string } | null;
	/** Deploy is allowed and starts once databases being created are ready: when, in words. */
	readonly waits?: string | null;
	/** What readiness says, each with what it is about, for the way to fix what blocks it. */
	readonly issues?: readonly Issue[];
};

/** The way to what stands in the way of deploying: said in words beside the page's Deploy, linked to here. */
export type Blocker = {
	/** What blocks it, for the button's title: the page's header says it. */
	readonly text: string;
	/** The words of the link to what blocks it: "Add Analytics", "Open Archive". */
	readonly action: string;
	readonly open: () => void;
};

/**
 * The canvas's bar of changes the deployed application does not have yet,
 * with the Deploy that gives it them: what Railway calls staged changes.
 * Here they are already saved; they wait only on a deploy. When Deploy
 * cannot run, the bar says why and links to it. On a phone, whose header has
 * no room for the reason, the bar shows whenever Deploy cannot run, changes
 * or not, so the reason is always beside a Deploy that cannot be pressed;
 * its list opens as a sheet, which a tap outside folds (that tap does
 * nothing else).
 */
export function PendingBar({
	changes,
	deploy,
	blocker,
	onOpen,
	onRevert,
	onDiscardAll,
	reverting = false,
}: {
	readonly changes: readonly PendingItem[];
	readonly deploy: DeployAction | undefined;
	/** When Deploy is blocked: what blocks it, as specifically as the canvas can tell. */
	readonly blocker: Blocker | null;
	readonly onOpen: (id: string) => void;
	/** Take a change back before it is deployed; not offered on a canvas only shown. */
	readonly onRevert?: ((change: PendingItem) => void) | undefined;
	/** Take back every change that can be, as one step. */
	readonly onDiscardAll?: (() => void) | undefined;
	/** A change is being taken back or saved: nothing else may be until it lands. */
	readonly reverting?: boolean;
}) {
	const [open, setOpen] = useState(false);
	const listId = useId();
	const ref = useRef<HTMLElement>(null);
	// Escape, or a press anywhere else (starting to draw a line, too), folds the list away.
	const fold = useCallback(() => setOpen(false), []);
	const onKey = useDismiss(ref, fold, open);
	// Revert, Discard all and the like take their own button away: focus stays in the list (the item
	// that took the reverted one's place, else the one before it), or on the bar (its count, Deploy),
	// or the canvas, never the page.
	const lastItem = useRef(-1);
	const itemAt = () => {
		const items = [...(ref.current?.querySelectorAll<HTMLElement>(".canvas-pending-list li[data-item]") ?? [])];
		const item = items[Math.min(lastItem.current, items.length - 1)];
		return lastItem.current < 0 || !item
			? []
			: [item.querySelector<HTMLElement>(".canvas-pending-revert:not(:disabled)"), item.querySelector<HTMLElement>(".canvas-pending-open")];
	};
	useFocusRescue(ref, () => [
		...itemAt(),
		ref.current?.querySelector<HTMLElement>(".canvas-pending-list .canvas-pending-revert"),
		ref.current?.querySelector<HTMLElement>(".canvas-pending-count"),
		ref.current?.querySelector<HTMLElement>(".canvas-pending-bar button, .canvas-pending-bar a"),
		ref.current?.closest<HTMLElement>(".canvas"),
		document.querySelector<HTMLElement>(".canvas"),
	]);
	const revertible = changes.filter((change) => change.revert !== null);
	const kept = changes.filter((change) => change.revert === null);
	const checking = !!deploy?.checking;
	const blocked = !!deploy && !checking && deploy.blocked !== null;
	const inFlight = deploy?.inFlight ?? null;
	// Nothing to deploy: only a phone shows the bar, and only to say why Deploy cannot run.
	const blockerOnly = changes.length === 0;
	if (blockerOnly && !(blocked && blocker && !inFlight)) return null;
	return (
		<section
			ref={ref}
			className="canvas-pending"
			data-blocker-only={blockerOnly || undefined}
			aria-label={blockerOnly ? "Why Deploy cannot run" : "Changes awaiting a deploy"}
			onKeyDown={open ? onKey : undefined}
			onFocus={(event) => {
				const item = event.target.closest("li[data-item]");
				lastItem.current = item
					? [...(ref.current?.querySelectorAll(".canvas-pending-list li[data-item]") ?? [])].indexOf(item)
					: -1;
			}}
		>
			{open && (
				// A phone's sheet covers the canvas: a tap outside it folds it and does nothing else.
				<button
					type="button"
					className="canvas-pending-scrim"
					aria-label="Fold the list of changes"
					tabIndex={-1}
					onClick={fold}
				/>
			)}
			{open && (
				<ul id={listId} className="canvas-pending-list">
					<li className="canvas-pending-sheet-head">
						<span>
							{changes.length} change{changes.length === 1 ? "" : "s"} to deploy
						</span>
						<button
							type="button"
							className="canvas-icon-button"
							aria-label="Fold the list of changes"
							onClick={fold}
						>
							<CloseIcon />
						</button>
					</li>
					{blocked && blocker && (
						// What blocks Deploy, whole: the bar can show only the start of it on a phone.
						<li className="canvas-pending-blocked">
							<span>{blocker.text}</span>
							<button type="button" className="link-button" onClick={blocker.open}>
								{blocker.action} ›
							</button>
						</li>
					)}
					{onDiscardAll && revertible.length > 1 && (
						<li className="canvas-pending-all">
							<span className="small muted">
								{kept.length
									? `${revertible.length} of ${changes.length} can be put back here; ${kept.map((c) => c.title).join(", ")} ${kept.length > 1 ? "go" : "goes"} with the code or the environment's settings.`
									: `All ${changes.length} can be put back here.`}
							</span>
							<button
								type="button"
								className="canvas-pending-revert"
								disabled={reverting}
								title="Put back every change listed that can be, as one step you can undo"
								onClick={onDiscardAll}
							>
								Discard all
							</button>
						</li>
					)}
					{changes.map((change) => (
						<li key={change.key} data-item data-warning={change.warning || undefined}>
							<button
								type="button"
								className="canvas-pending-open"
								title={`Open ${change.title}`}
								onClick={() => onOpen(change.card)}
							>
								<span className="canvas-card-badge" data-change={change.badge}>
									{change.badge}
								</span>
								<strong>{change.title}</strong>
								<span className="muted">· {change.says}</span>
							</button>
							{change.revert && onRevert && (
								<button
									type="button"
									className="canvas-pending-revert"
									disabled={reverting}
									title={
										change.reverts
											? `Revert: ${change.reverts}`
											: `Put ${change.title} back as it is deployed`
									}
									aria-label={`Revert ${change.title}: ${change.says}`}
									onClick={() => onRevert(change)}
								>
									Revert
								</button>
							)}
						</li>
					))}
				</ul>
			)}
			<div className="canvas-pending-bar" data-blocked={blocked || undefined}>
				{!blockerOnly && (
				<button
					type="button"
					className="canvas-pending-count"
					aria-expanded={open}
					aria-controls={open ? listId : undefined}
					onClick={() => setOpen(!open)}
				>
					<span className="canvas-dot accent" aria-hidden="true" />
					{/* While a deploy is on its way, the changes are what it is deploying. */}
					{inFlight
						? /queued/iu.test(inFlight.label)
							? `${changes.length} change${changes.length === 1 ? "" : "s"} queued to deploy`
							: `Deploying ${changes.length} change${changes.length === 1 ? "" : "s"}…`
						: (
							<span>
								{changes.length} change{changes.length === 1 ? "" : "s"}
								<span className="canvas-pending-words"> to deploy</span>
							</span>
						)}
					<span aria-hidden="true">{open ? "▾" : "▴"}</span>
				</button>
				)}
				{inFlight ? (
					<a className="canvas-pending-blocker canvas-pending-blocker-link" href={inFlight.href}>
						View progress ›
					</a>
				) : (
					blocked &&
					blocker && (
						// What blocks it is said beside the page's Deploy; here, the way to it.
						<button
							type="button"
							className="canvas-pending-blocker"
							title={blocker.text}
							aria-label={`${blocker.text}: ${blocker.action}`}
							onClick={blocker.open}
						>
							{/* Said here only where the page's header has no room for it: a phone's. */}
							<span className="canvas-pending-blocker-text">{blocker.text}</span>
							<span className="canvas-pending-blocker-link">{blocker.action} ›</span>
						</button>
					)
				)}
				{/* While a deploy is on its way, the link to it stands in for Deploy. */}
				{inFlight ? null : deploy ? (
					<Button
						tone="primary"
						size="sm"
						disabled={deploy.busy || blocked || checking}
						title={
							checking
								? "Checking readiness"
								: blocked
									? (blocker?.text ?? deploy.blocked ?? undefined)
									: (deploy.waits ?? undefined)
						}
						onClick={deploy.run}
					>
						{deploy.busy ? "Starting…" : checking ? "Checking…" : "Deploy"}
					</Button>
				) : (
					<span className="small muted">Applied on the next deploy</span>
				)}
			</div>
		</section>
	);
}
