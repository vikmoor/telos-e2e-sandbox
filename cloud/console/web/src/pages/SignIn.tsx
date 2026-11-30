import { useState } from "react";
import {
	type SessionInfo,
	signInWithEmail,
	signInWithGitHub,
	signUpWithEmail,
} from "../session.ts";
import { Button, Field } from "../ui.tsx";

export function SignIn({
	error: initialError,
	onAuthenticated,
}: {
	readonly error: string | null;
	readonly onAuthenticated: (session: SessionInfo) => void;
}) {
	const [mode, setMode] = useState<"signin" | "signup">("signin");
	const [name, setName] = useState("");
	const [email, setEmail] = useState("");
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(initialError);

	const submit = async (event: React.FormEvent) => {
		event.preventDefault();
		setBusy(true);
		setError(null);
		try {
			const session =
				mode === "signup"
					? await signUpWithEmail(name.trim() || email.split("@")[0] || "User", email.trim(), password)
					: await signInWithEmail(email.trim(), password);
			onAuthenticated(session);
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : String(failure));
		} finally {
			setBusy(false);
		}
	};

	const githubSignIn = async () => {
		setBusy(true);
		setError(null);
		try {
			await signInWithGitHub();
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : String(failure));
			setBusy(false);
		}
	};

	return (
		<div className="signin-wrap">
			<div className="card signin">
				<div className="card-body">
					<div className="brand">
						<span className="logo" />
						Telos Console
					</div>
					<p className="muted">
						{mode === "signin"
							? "Sign in to manage your workspaces, environments, and deployments in your own cloud accounts."
							: "Create a Telos account. Your applications, databases, and builds always stay in your own accounts."}
					</p>

					<div style={{ marginBottom: "1rem" }}>
						<Button
							type="button"
							disabled={busy}
							onClick={() => void githubSignIn()}
							style={{ width: "100%" }}
						>
							Continue with GitHub
						</Button>
					</div>

					<form className="form" onSubmit={(e) => void submit(e)}>
						{mode === "signup" && (
							<Field label="Name">
								<input
									className="input"
									type="text"
									required
									placeholder="Ada Lovelace"
									value={name}
									onChange={(e) => setName(e.target.value)}
									disabled={busy}
								/>
							</Field>
						)}
						<Field label="Email">
							<input
								className="input"
								type="email"
								required
								autoComplete="email"
								placeholder="you@company.com"
								value={email}
								onChange={(e) => setEmail(e.target.value)}
								disabled={busy}
							/>
						</Field>
						<Field label="Password">
							<input
								className="input"
								type="password"
								required
								minLength={8}
								autoComplete={
									mode === "signup" ? "new-password" : "current-password"
								}
								placeholder="At least 8 characters"
								value={password}
								onChange={(e) => setPassword(e.target.value)}
								disabled={busy}
							/>
						</Field>
						{error && <div className="notice error">{error}</div>}
						<Button
							tone="primary"
							type="submit"
							disabled={busy}
							style={{ width: "100%" }}
						>
							{busy
								? mode === "signup"
									? "Creating account…"
									: "Signing in…"
								: mode === "signup"
									? "Create account"
									: "Sign in"}
						</Button>
					</form>

					<p className="small muted" style={{ marginTop: "1rem" }}>
						{mode === "signin" ? (
							<>
								New to Telos?{" "}
								<button
									type="button"
									className="btn sm ghost"
									onClick={() => {
										setMode("signup");
										setError(null);
									}}
								>
									Create an account
								</button>
							</>
						) : (
							<>
								Already have an account?{" "}
								<button
									type="button"
									className="btn sm ghost"
									onClick={() => {
										setMode("signin");
										setError(null);
									}}
								>
									Sign in
								</button>
							</>
						)}
					</p>
				</div>
			</div>
		</div>
	);
}
