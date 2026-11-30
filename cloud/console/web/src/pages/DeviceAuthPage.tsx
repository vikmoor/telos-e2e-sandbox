import { useState } from "react";
import { Button, Field, Page } from "../ui.tsx";

export function DeviceAuthPage({
	initialCode = "",
}: {
	readonly initialCode?: string;
}) {
	const [userCode, setUserCode] = useState(initialCode);
	const [status, setStatus] = useState<"idle" | "approved" | "denied">("idle");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const act = async (decision: "approve" | "deny") => {
		setBusy(true);
		setError(null);
		try {
			const code = userCode.trim();
			const verifyRes = await fetch(
				`/api/auth/device?user_code=${encodeURIComponent(code)}`,
				{ credentials: "include" },
			);
			if (!verifyRes.ok) {
				const body = (await verifyRes.json().catch(() => ({}))) as {
					message?: string;
					error_description?: string;
				};
				throw new Error(
					body.error_description ??
						body.message ??
						`Invalid verification code (${verifyRes.status})`,
				);
			}
			const res = await fetch(`/api/auth/device/${decision}`, {
				method: "POST",
				credentials: "include",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ userCode: code }),
			});
			if (!res.ok) {
				const body = (await res.json().catch(() => ({}))) as {
					message?: string;
					error_description?: string;
				};
				throw new Error(
					body.error_description ??
						body.message ??
						`Request failed (${res.status})`,
				);
			}
			setStatus(decision === "approve" ? "approved" : "denied");
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : String(failure));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Page
			title="Authorize Telos CLI"
			crumbs={[{ label: "CLI Sign-In" }]}
			sub="Confirm the verification code printed by `telos login` in your terminal."
		>
			<div className="card" style={{ maxWidth: "28rem" }}>
				<div className="card-body">
					{status === "approved" ? (
						<p className="notice">
							Device authorized. You can return to your terminal now.
						</p>
					) : status === "denied" ? (
						<p className="notice error">Device authorization denied.</p>
					) : (
						<div className="form">
							<Field label="Verification code">
								<input
									className="input mono"
									value={userCode}
									onChange={(e) => setUserCode(e.target.value)}
									placeholder="ABCD-1234"
									disabled={busy}
								/>
							</Field>
							{error && <p className="notice error">{error}</p>}
							<div style={{ display: "flex", gap: "0.75rem" }}>
								<Button
									tone="primary"
									disabled={busy || !userCode.trim()}
									onClick={() => void act("approve")}
								>
									{busy ? "Authorizing…" : "Approve CLI"}
								</Button>
								<Button
									tone="danger"
									disabled={busy || !userCode.trim()}
									onClick={() => void act("deny")}
								>
									Deny
								</Button>
							</div>
						</div>
					)}
				</div>
			</div>
		</Page>
	);
}
