import { useState } from "react";
import { registry } from "~telos/browser";
import { href, navigateHash } from "../router.ts";
import { describe } from "../session.ts";
import { Button, Page, Pill, Show, useLoad, useToast } from "../ui.tsx";

export function InvitePage({
	id,
	onAccepted,
}: {
	readonly id: string;
	readonly onAccepted: (workspaceSlug: string) => Promise<void>;
}) {
	const [loaded, reload] = useLoad(
		() => registry.getWorkspaceInvitation({ id }),
		[id],
	);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const toast = useToast();

	const accept = async () => {
		setBusy(true);
		setError(null);
		try {
			const res = await registry.acceptWorkspaceInvitation({ id });
			await onAccepted(res.workspaceSlug);
			toast(`Joined workspace ${res.workspaceSlug}`);
			navigateHash(href.projects());
		} catch (failure) {
			setError(describe(failure));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Page title="Workspace Invitation" crumbs={[{ label: "Invite" }]}>
			<Show
				of={loaded}
				retry={
					<Button size="sm" onClick={reload}>
						Retry
					</Button>
				}
			>
				{({ invitation }) => (
					<div className="card" style={{ maxWidth: "32rem" }}>
						<div className="card-body">
							<h2>Join {invitation.workspaceName}</h2>
							<p className="muted">
								You were invited as <Pill>{invitation.role}</Pill> for{" "}
								<span className="mono">{invitation.email}</span>.
							</p>
							{error && <p className="notice error">{error}</p>}
							<div style={{ display: "flex", gap: "0.75rem", marginTop: "1rem" }}>
								<Button
									tone="primary"
									disabled={busy}
									onClick={() => void accept()}
								>
									{busy ? "Joining…" : "Accept invitation"}
								</Button>
								<a className="btn ghost" href={href.projects()}>
									Cancel
								</a>
							</div>
						</div>
					</div>
				)}
			</Show>
		</Page>
	);
}
