import { registry } from "~telos/browser";
import { Button, useAction, useLoad, when } from "../ui.tsx";
import { Dialog } from "../Dialog.tsx";

export type RollbackOptions = Awaited<
	ReturnType<typeof registry.rollbackOptions>
>;
export type RollbackCandidate = RollbackOptions["candidates"][number];

/** What an environment can be rolled back to, and whether it is rolled back now. Nothing is asked when no environment is given. */
export function useRollback(project: string, environment: string | undefined) {
	return useLoad(
		async () =>
			environment
				? await registry.rollbackOptions({ project, environment })
				: null,
		[project, environment],
	);
}

const short = (sha: string) => sha.slice(0, 7);

/** Shown while an environment is rolled back: where it was put, and the way forward again. */
export function RolledBackNotice({
	project,
	environment,
	options,
	reload,
}: {
	readonly project: string;
	readonly environment: string;
	readonly options: RollbackOptions;
	readonly reload: () => void;
}) {
	const { run, busy } = useAction(reload);
	const rolledBack = options.rolledBack;
	const pending = options.pending;
	if (!rolledBack && pending)
		return (
			<div className="workspace-notice" role="status">
				<div>
					<strong>
						Rolling back to {short(pending.sha)}
						{options.paused ? " · deploys on push wait for it" : ""}
					</strong>
					<p>
						Nothing has changed yet. If the rollback fails, what is live stays
						live and deploys on push carry on.
					</p>
				</div>
			</div>
		);
	if (!rolledBack) return null;
	return (
		<div className="workspace-notice" role="status">
			<div>
				<strong>
					Rolled back to {short(rolledBack.sha)}
					{options.paused ? " · deploys on push are paused" : ""}
				</strong>
				<p>
					{options.paused
						? "Pushes to this environment's branch will not deploy until you resume. Resuming deploys nothing by itself: the next push deploys, or use Deploy to go to the branch head now."
						: "Use Deploy to go to the branch head again."}
				</p>
			</div>
			<Button
				size="sm"
				disabled={busy}
				onClick={() =>
					void run(
						() => registry.resumeDeploys({ project, environment }),
						options.paused ? "Deploys on push resumed" : "Rollback ended",
					)
				}
			>
				{busy ? "Resuming…" : options.paused ? "Resume" : "Dismiss"}
			</Button>
		</div>
	);
}

/** Confirm a rollback: what comes back with the earlier deploy, and what does not. */
export function RollbackDialog({
	project,
	environment,
	candidate,
	live,
	automatic,
	onClose,
	onDone,
}: {
	readonly project: string;
	readonly environment: string;
	readonly candidate: RollbackCandidate;
	readonly live: NonNullable<RollbackOptions["live"]>;
	/** Whether this environment deploys on push, which a rollback pauses. */
	readonly automatic: boolean;
	readonly onClose: () => void;
	readonly onDone: () => void;
}) {
	const { run, busy } = useAction(() => {
		onDone();
		onClose();
	});
	const migrations = candidate.migrations;
	const applied = (migrations ?? []).flatMap((entry) =>
		entry.names.map((name) => `${entry.database}: ${name}`),
	);
	return (
		<Dialog
			title={`Roll back to ${short(candidate.sha)}`}
			subtitle={`${project} / ${environment} · deployed ${when(candidate.deployedAt)}`}
			busy={busy}
			dirty={false}
			onClose={onClose}
		>
			{(requestClose) => (
				<div className="integration-modal-body form">
					<p>
						This runs a new deploy of commit{" "}
						<strong>{short(candidate.sha)}</strong>
						{candidate.settingsDiffer
							? " with the settings it was deployed with, which differ from the settings saved now. The saved settings are not changed."
							: " with the settings it was deployed with."}{" "}
						It replaces {short(live.sha)}, which is live now, and takes as long
						as any deploy.
					</p>
					{candidate.blocked ? (
						<p className="notice error" role="alert">
							{candidate.blocked}
						</p>
					) : (
						<>
							{migrations === null ? (
								<p className="notice">
									Which database migrations were applied since this deploy
									cannot be determined. Any that were stay applied: the earlier
									code will run against the database as it is now.
								</p>
							) : applied.length > 0 ? (
								<div className="notice">
									<strong>
										{applied.length === 1
											? "1 database migration stays applied"
											: `${applied.length} database migrations stay applied`}
									</strong>
									<p>
										Databases are not rolled back. The earlier code will run
										against the newer schema, so check that it can:
									</p>
									<ul>
										{applied.map((name) => (
											<li key={name}>
												<code>{name}</code>
											</li>
										))}
									</ul>
								</div>
							) : (
								<p className="small muted">
									No database migrations were applied since this deploy.
								</p>
							)}
							<p className="small muted">
								Secrets keep the values they have now.
								{automatic
									? " Deploys on push pause until you resume them."
									: ""}
							</p>
						</>
					)}
					<div className="integration-footer">
						<Button disabled={busy} onClick={requestClose}>
							Cancel
						</Button>
						<Button
							tone="danger"
							disabled={busy || !!candidate.blocked}
							onClick={() =>
								void run(
									() => registry.rollbackDeploy({ project, id: candidate.id }),
									"Rollback queued",
								)
							}
						>
							{busy ? "Starting…" : `Roll back to ${short(candidate.sha)}`}
						</Button>
					</div>
				</div>
			)}
		</Dialog>
	);
}
