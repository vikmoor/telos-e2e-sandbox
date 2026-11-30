import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Button } from "./ui.tsx";

/** Native dialog supplies focus trapping, inert background, and Escape handling. */
export function Dialog({
	className,
	title,
	subtitle,
	busy,
	dirty,
	onClose,
	back,
	children,
}: {
	readonly className?: string;
	readonly title: string;
	readonly subtitle: string;
	readonly busy: boolean;
	readonly dirty: boolean;
	readonly onClose: () => void;
	readonly back?: { readonly label: string; readonly onSelect: () => void } | undefined;
	readonly children: (requestClose: () => void) => ReactNode;
}) {
	const ref = useRef<HTMLDialogElement>(null);
	const titleId = useId();
	const descriptionId = useId();
	const [discardAction, setDiscardAction] = useState<(() => void) | null>(null);
	const discarding = discardAction !== null;
	useEffect(() => {
		const trigger = document.activeElement;
		const dialog = ref.current;
		const overflow = document.body.style.overflow;
		dialog?.showModal();
		// Opening a dialog focuses its first control (its close button); the field marked for it is where typing starts.
		dialog?.querySelector<HTMLElement>("[data-autofocus]")?.focus();
		document.body.style.overflow = "hidden";
		return () => {
			dialog?.close();
			document.body.style.overflow = overflow;
			if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
		};
	}, []);
	const close = (action = onClose) => {
		if (busy) return;
		if (dirty) setDiscardAction(() => action);
		else action();
	};
	const keepEditing = () => {
		setDiscardAction(null);
		ref.current?.querySelector<HTMLButtonElement>('button[aria-label="Close dialog"]')?.focus();
	};
	return (
		<dialog
			ref={ref}
			className={`integration-modal ${className ?? ""}`}
			aria-labelledby={titleId}
			aria-describedby={descriptionId}
			onCancel={(event) => {
				event.preventDefault();
				if (discarding) keepEditing();
				else close();
			}}
		>
			<header className="integration-modal-head">
				<div>
					{back && !discarding && (
						<button
							type="button"
							className="integration-back"
							disabled={busy}
							onClick={() => close(back.onSelect)}
						>
							← {back.label}
						</button>
					)}
					<h2 id={titleId}>{discarding ? "Discard changes?" : title}</h2>
					<p id={descriptionId}>{discarding ? "Your unsaved changes will be lost." : subtitle}</p>
				</div>
				<Button tone="ghost" disabled={busy} aria-label="Close dialog" onClick={() => close()}>
					×
				</Button>
			</header>
			{discarding && (
				<div className="integration-modal-body">
					<div className="integration-footer">
						<Button autoFocus onClick={keepEditing}>
							Keep editing
						</Button>
						<Button tone="danger" onClick={() => discardAction?.()}>
							Discard changes
						</Button>
					</div>
				</div>
			)}
			<div hidden={discarding}>{children(() => close())}</div>
		</dialog>
	);
}
