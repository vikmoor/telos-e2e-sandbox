import { useLive } from "../live.ts";
import { sameReading } from "../reading.ts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { registry } from "~telos/browser";
import { isUnauthorized, messageOf, signOut } from "../session.ts";
import { Freshness } from "../freshness.ts";
import { useSettingsEdits } from "../settingsEdits.ts";
import { Button, Card, Confirm, type Loaded, Show, useAction } from "../ui.tsx";
import { href } from "../router.ts";

type RequirementsResult = Awaited<ReturnType<typeof registry.getRequirements>>;

/**
 * An environment's deployment readiness, read again every few seconds and
 * at once after any edit of it lands. From the moment an edit starts until
 * a reading asked for after it ends arrives, `checking` is true: what was
 * read before says nothing about how it stands now, and Deploy must wait.
 */
export function useRequirements(
	project: string,
	environment: string,
): [Loaded<RequirementsResult>, () => void, boolean] {
	const [result, setResult] = useState<Loaded<RequirementsResult>>({ state: "loading" });
	const [checking, setChecking] = useState(false);
	const freshness = useMemo(() => new Freshness(), []);
	const live = useRef(true);
	const reload = useCallback(() => {
		const ticket = freshness.ask();
		registry.getRequirements({ project, environment }).then(
			(value) => {
				if (!live.current || !freshness.fresh(ticket)) return;
				// The same reading again keeps the one shown: nothing redraws for it.
				setResult((current) =>
					current.state === "ready" && sameReading(current.value, value)
						? current
						: { state: "ready", value },
				);
				setChecking(false);
			},
			(error: unknown) => {
				if (isUnauthorized(error)) void signOut();
				if (!live.current || !freshness.fresh(ticket)) return;
				setResult({ state: "error", message: messageOf(error) });
				setChecking(false);
			},
		);
	}, [project, environment, freshness]);
	useEffect(() => {
		live.current = true;
		setResult({ state: "loading" });
		reload();
		return () => {
			live.current = false;
		};
	}, [reload]);
	// Read again every few seconds while the page is seen, and at once when it is seen again.
	useLive(reload, { every: 5000 });
	useSettingsEdits(project, environment, {
		start: () => {
			freshness.start();
			setChecking(true);
		},
		end: () => {
			freshness.end();
			if (!freshness.editing) reload();
		},
	});
	return [result, reload, checking];
}

export function Requirements({
	project,
	environment,
	state,
	reload,
}: {
	readonly project: string;
	readonly environment: string;
	readonly state: ReturnType<typeof useRequirements>[0];
	readonly reload: () => void;
}) {
	const { run, busy } = useAction(reload);
	return (
		<Card title="Deployment readiness">
			<Show of={state} retry={<Button onClick={reload}>Retry</Button>}>
				{(data) => (
					<>
						<p>
							{data.ready
								? "Ready to deploy"
								: data.inspection?.status === "failed"
									? "Could not read requirements"
									: data.catalog
										? "Finish setup before deploying"
										: data.inspection
											? "Reading requirements from GitHub…"
											: "Read what this commit requires before your first deployment"}
						</p>
						{data.source && (
							<p className="small muted">
								Commit {data.source.sha.slice(0, 12)}
							</p>
						)}
						{data.inspection?.error && (
							<p role="alert">{data.inspection.error}</p>
						)}
						{data.problems.map((problem) => (
							<p key={problem}>
								{problem}{" "}
								<a
									href={
										problem.startsWith("Set required secret")
											? href.environment(project, environment, "secrets")
											: /database resource/iu.test(problem)
												? href.environment(project, environment)
												: href.connections()
									}
								>
									{/database resource/iu.test(problem)
										? "Show on the canvas →"
										: "Resolve →"}
								</a>
							</p>
						))}
						{data.inspection?.endable && (
							<Confirm
								label={
									data.inspection.endable === "cancel"
										? "Cancel reading"
										: "Mark as failed"
								}
								armed={
									data.inspection.endable === "cancel"
										? "Nothing has been read. Cancel it?"
										: "Its build may still run. Mark as failed?"
								}
								onConfirm={() => {
									const id = data.inspection?.id ?? "";
									void run(
										() => registry.failInspection({ project, id }),
										"Marked as failed",
									);
								}}
							/>
						)}
						{(!data.inspection || data.inspection.status === "failed") && (
							<Button
								disabled={busy || !data.source}
								onClick={() =>
									void run(
										() =>
											registry.readRequirements({ project, environment }),
										"Reading requirements",
									)
								}
							>
								{data.inspection ? "Retry" : "Read requirements"}
							</Button>
						)}
					</>
				)}
			</Show>
		</Card>
	);
}
