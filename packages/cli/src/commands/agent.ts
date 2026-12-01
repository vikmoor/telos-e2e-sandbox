import type { Command } from "../index.ts";
import { readStoredAuth } from "./login.ts";

const usage = [
	"Usage: telos agent grant <project> <label>",
	"       telos agent list <project>",
	"       telos agent revoke <project> <id>",
	"       telos agent status | deploy  (uses TELOS_AGENT_TOKEN)",
].join("\n");

export const agent: Command = {
	name: "agent",
	summary:
		"Manage scoped agent grants or inspect and deploy the granted dev environment",
	help: usage,
	async run({ args }) {
		const [action, project, value] = args;
		const operational =
			args.length === 1 && (action === "status" || action === "deploy");
		const list = args.length === 2 && action === "list" && project;
		const manage =
			args.length === 3 &&
			(action === "grant" || action === "revoke") &&
			project &&
			value;
		if (!operational && !list && !manage) throw new Error(usage);

		const auth = operational ? undefined : readStoredAuth();
		const token = operational ? process.env.TELOS_AGENT_TOKEN : auth?.token;
		if (!token)
			throw new Error(
				operational
					? "Set TELOS_AGENT_TOKEN to the scoped grant."
					: "Run telos login as a workspace admin first.",
			);
		const base = new URL(
			auth?.consoleUrl ??
				process.env.TELOS_CONSOLE_URL ??
				"https://console.telos.dev",
		);
		if (
			base.protocol !== "https:" &&
			!(
				base.protocol === "http:" &&
				["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)
			)
		)
			throw new Error("Use an HTTPS Console URL.");
		const path = operational
			? action === "deploy"
				? "/api/agent/deploy"
				: "/api/agent"
			: `/api/projects/${encodeURIComponent(project ?? "")}/agents${action === "revoke" ? `/${encodeURIComponent(value ?? "")}` : ""}`;
		const headers = new Headers({ authorization: `Bearer ${token}` });
		if (auth?.workspaceSlug)
			headers.set("x-telos-workspace", auth.workspaceSlug);
		if (action === "grant") headers.set("content-type", "application/json");
		const response = await fetch(new URL(path, base), {
			method:
				action === "grant" || action === "deploy"
					? "POST"
					: action === "revoke"
						? "DELETE"
						: "GET",
			headers,
			redirect: "error",
			...(action === "grant" ? { body: JSON.stringify({ label: value }) } : {}),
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
		console.log(JSON.stringify(body, null, 2));
	},
};
