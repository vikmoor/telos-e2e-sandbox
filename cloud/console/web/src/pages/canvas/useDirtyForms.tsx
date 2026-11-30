import { useCallback, useEffect, useRef, useState } from "react";
import { useLeaveGuard } from "../../router.ts";
import { Button } from "../../ui.tsx";
import { Dialog } from "../../Dialog.tsx";
import { DiscardChanges, editable, type SaveEdits } from "./Drawer.tsx";

/** Asks, before deploying, about what the canvas holds unsaved; `go` deploys. */
export type DeployGuard = (go: () => void) => void;

/**
 * The forms in the canvas's drawers that hold unsaved changes, and the
 * questions asked about them: before anything closes or replaces a drawer,
 * before leaving the page by any way, and before deploying, which would
 * otherwise deploy without them (Save and deploy, Deploy without them, or
 * Cancel, with nothing queued until one is chosen).
 */
export function useDirtyForms({
	onDiscarded,
	forDeploy,
}: {
	readonly onDiscarded: () => void;
	/** Set while "Save and deploy" saves: what is saved goes with the deploy, and says so. */
	readonly forDeploy?: { current: boolean };
}) {
	const forms = useRef(new Map<string, SaveEdits | undefined>());
	const [dirtyNow, setDirtyNow] = useState(false);
	const report = useCallback((key: string, dirty: boolean, save?: SaveEdits) => {
		if (dirty) forms.current.set(key, save);
		else forms.current.delete(key);
		setDirtyNow(forms.current.size > 0);
	}, []);
	const isDirty = useCallback(() => forms.current.size > 0, []);
	const [discarding, setDiscarding] = useState<(() => void) | null>(null);
	const stayOnPage = useRef<(() => void) | null>(null);
	const [deploying, setDeploying] = useState<(() => void) | null>(null);
	const [saving, setSaving] = useState(false);
	const guard = useCallback(
		(action: () => void) => {
			if (isDirty()) setDiscarding(() => action);
			else action();
		},
		[isDirty],
	);
	const guardDeploy = useCallback<DeployGuard>(
		(go) => {
			if (isDirty()) setDeploying(() => go);
			else go();
		},
		[isDirty],
	);
	// The field last edited in a drawer: Keep editing goes back to it, not to the link that asked.
	const field = useRef<HTMLElement | null>(null);
	useEffect(() => {
		const onFocus = (event: FocusEvent) => {
			const target = event.target;
			if (target instanceof HTMLElement && editable(target) && target.closest(".canvas-drawer"))
				field.current = target;
		};
		document.addEventListener("focusin", onFocus);
		return () => document.removeEventListener("focusin", onFocus);
	}, []);
	const keepEditing = () => {
		stayOnPage.current?.();
		stayOnPage.current = null;
		setDiscarding(null);
		// After the prompt has given focus back to what opened it.
		requestAnimationFrame(() => {
			const back = field.current;
			if (back?.isConnected && !back.matches(":disabled")) back.focus();
		});
	};
	// Every other way off the page (a link, Back, reload) asks the same question.
	useLeaveGuard(dirtyNow, (leave, stay) => {
		stayOnPage.current = stay;
		setDiscarding(() => leave);
	});
	const forget = () => {
		forms.current.clear();
		setDirtyNow(false);
		onDiscarded();
	};
	const dialogs = (
		<>
			{discarding && (
				<DiscardChanges
					onKeep={keepEditing}
					onDiscard={() => {
						const action = discarding;
						stayOnPage.current = null;
						forget();
						setDiscarding(null);
						action();
					}}
				/>
			)}
			{deploying && (
				<Dialog
					title="Deploy with unsaved changes?"
					subtitle="A drawer holds changes that are not saved yet. A deploy takes only what is saved."
					busy={saving}
					dirty={false}
					onClose={() => setDeploying(null)}
				>
					{(requestClose) => (
						<div className="integration-modal-body">
							<div className="integration-footer">
								<Button onClick={requestClose}>Cancel</Button>
								<Button
									onClick={() => {
										const go = deploying;
										forget();
										setDeploying(null);
										go();
									}}
								>
									Deploy without them
								</Button>
								<Button
									tone="primary"
									data-autofocus
									disabled={saving}
									onClick={() => {
										const go = deploying;
										setSaving(true);
										if (forDeploy) forDeploy.current = true;
										void Promise.all([...forms.current.values()].map((save) => save?.() ?? false))
											.then((saved) => {
												if (forDeploy) forDeploy.current = false;
												setDeploying(null);
												// A form that could not save says why where it is; nothing is deployed.
												if (saved.every(Boolean)) go();
											})
											.finally(() => {
												if (forDeploy) forDeploy.current = false;
												setSaving(false);
											});
									}}
								>
									{saving ? "Saving…" : "Save and deploy"}
								</Button>
							</div>
						</div>
					)}
				</Dialog>
			)}
		</>
	);
	return { report, isDirty, guard, guardDeploy, dialogs };
}
