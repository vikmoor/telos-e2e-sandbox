import { useEffect, useRef } from "react";

/**
 * Edits to an environment's settings or resources on their way to the
 * server (a binding, what a service runs on, a database added or deleted).
 * Anything read about the environment before one lands, its deployment
 * readiness above all, no longer says how it stands: whoever shows such a
 * reading listens here, holds it as "checking" from the moment an edit
 * starts, and reads again once it ends.
 */
const EVENT = "telos:settings-edit";

type EditEvent = CustomEvent<{
	readonly project: string;
	readonly environment: string;
	readonly phase: "start" | "end";
}>;

const dispatch = (
	project: string,
	environment: string,
	phase: "start" | "end",
) =>
	window.dispatchEvent(
		new CustomEvent(EVENT, { detail: { project, environment, phase } }),
	);

/** Run `work`, an edit of `environment`, saying when it starts and when it ends, however it ends. */
export async function announceEdit<T>(
	project: string,
	environment: string,
	work: () => Promise<T>,
): Promise<T> {
	dispatch(project, environment, "start");
	try {
		return await work();
	} finally {
		dispatch(project, environment, "end");
	}
}

/** Say that `environment` changed just now, by an edit already made. */
export function announceChanged(project: string, environment: string) {
	dispatch(project, environment, "start");
	dispatch(project, environment, "end");
}

/** Hear when edits of `environment` start and end. */
export function useSettingsEdits(
	project: string,
	environment: string,
	on: { readonly start: () => void; readonly end: () => void },
) {
	const latest = useRef(on);
	latest.current = on;
	useEffect(() => {
		const listener = (event: Event) => {
			const { detail } = event as EditEvent;
			if (detail.project !== project || detail.environment !== environment)
				return;
			if (detail.phase === "start") latest.current.start();
			else latest.current.end();
		};
		window.addEventListener(EVENT, listener);
		return () => window.removeEventListener(EVENT, listener);
	}, [project, environment]);
}
