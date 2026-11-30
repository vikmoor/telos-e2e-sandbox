import { useMemo, useState } from "react";
import { registry } from "~telos/browser";
import { SettingsRevision } from "./revision.ts";

/**
 * The canvas's one holder of the project's settings revision
 * (`SettingsRevision`), and the revision it knows now, for what must wait
 * until a reading of the settings has caught up with the canvas's own
 * writes (a form built from the configuration it read).
 */
export function useSettingsRevision(project: string) {
	const [known, setKnown] = useState<string | null>(null);
	const revisions = useMemo(
		() =>
			new SettingsRevision({
				fetch: () =>
					registry.getConfig({ project }).then(({ revision }) => revision),
				changed: setKnown,
			}),
		[project],
	);
	return { revisions, known };
}
