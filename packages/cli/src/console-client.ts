import { compileApplication } from "@telos/compiler";
import { readStoredAuth } from "./commands/login.ts";

/** An authenticated, read-only Console client. Let API authorization resolve the selected workspace. */
export function consoleReader(workspace?: string) {
	if (workspace !== undefined && (!workspace.trim() || workspace === "true"))
		throw new Error("Pass a workspace slug with --workspace.");
	const auth = readStoredAuth();
	if (!auth) throw new Error("Run telos login to inspect hosted settings.");
	const base = new URL(auth.consoleUrl);
	if (
		base.protocol !== "https:" &&
		!(
			base.protocol === "http:" &&
			["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)
		)
	)
		throw new Error("Use an HTTPS Console URL.");
	const selected = workspace?.trim() ?? auth.workspaceSlug;
	const headers = new Headers({ authorization: `Bearer ${auth.token}` });
	if (selected) headers.set("x-telos-workspace", selected);

	return {
		async get<T>(path: string): Promise<T> {
			const response = await fetch(new URL(`/api${path}`, base), {
				headers,
				redirect: "error",
			});
			const body: unknown = await response.json().catch(() => undefined);
			if (!response.ok) {
				const message = (body as { error?: { message?: unknown } } | undefined)
					?.error?.message;
				throw new Error(
					typeof message === "string"
						? message
						: `Console returned HTTP ${response.status}.`,
				);
			}
			if (body === undefined)
				throw new Error("Console returned an invalid JSON response.");
			return body as T;
		},
	};
}

export function projectPath(root: string, project?: string): string {
	if (project === "" || project === "true")
		throw new Error("Pass a project name with --project.");
	return `/projects/${encodeURIComponent(project ?? compileApplication(root).app.name)}`;
}

export function printConsole(value: unknown): void {
	console.log(JSON.stringify(value, null, "\t"));
}
