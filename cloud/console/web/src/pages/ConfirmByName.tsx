import { type ReactNode, useState } from "react";
import { messageOf } from "../session.ts";
import { Button, Field, useInlineAction } from "../ui.tsx";
import { Dialog } from "../Dialog.tsx";

/**
 * A dialog for something that cannot be undone: it acts only once the
 * person has typed the thing's name. With `typed` false (something seconds
 * old that holds nothing yet) it is a plain confirm.
 */
export function ConfirmByName({
	title,
	subtitle,
	name,
	label,
	busyLabel,
	action,
	onClose,
	typed = true,
	children,
}: {
	readonly title: string;
	readonly subtitle: string;
	/** What must be typed. */
	readonly name: string;
	/** The danger button's words, at rest and while the action runs. */
	readonly label: string;
	readonly busyLabel: string;
	/** Given what was typed, which the server checks again. */
	readonly action: (confirm: string) => Promise<void>;
	readonly onClose: () => void;
	/** Whether the name must be typed; when not, the danger button acts at once. */
	readonly typed?: boolean;
	/** What will happen, said above the field. */
	readonly children: ReactNode;
}) {
	const [confirm, setConfirm] = useState("");
	const { busy, run, errorView } = useInlineAction(messageOf);
	return (
		<Dialog
			title={title}
			subtitle={subtitle}
			busy={busy}
			dirty={false}
			onClose={onClose}
		>
			{(requestClose) => (
				<div className="integration-modal-body">
					<form
						className="form"
						onSubmit={(event) => {
							event.preventDefault();
							void run(() => action(typed ? confirm : name));
						}}
					>
						{children}
						{typed && (
						<Field label={`Type ${name} to confirm`}>
							<input
								className="input"
								data-autofocus
								autoComplete="off"
								spellCheck={false}
								value={confirm}
								disabled={busy}
								onChange={(e) => setConfirm(e.target.value)}
							/>
						</Field>
						)}
						{errorView}
						<div className="integration-footer">
							<Button disabled={busy} onClick={requestClose}>
								Cancel
							</Button>
							<Button
								tone="danger"
								type="submit"
								disabled={busy || (typed && confirm !== name)}
								{...(typed ? {} : { "data-autofocus": true })}
							>
								{busy ? busyLabel : label}
							</Button>
						</div>
					</form>
				</div>
			)}
		</Dialog>
	);
}
