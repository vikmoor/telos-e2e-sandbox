import { afterEach, expect, it, vi } from "vitest";
import { config } from "./config.ts";
import { connection } from "./connection.ts";
import { provider } from "./provider.ts";
import { resource } from "./resource.ts";
import { secret } from "./secret.ts";
import { workspace } from "./workspace.ts";

vi.mock("./login.ts", () => ({
	readStoredAuth: () => ({
		consoleUrl: "https://console.example.test",
		token: "test-session",
		workspaceSlug: "personal",
	}),
}));

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it("uses the selected Console workspace and refuses credential mutations", async () => {
	const fetch = vi.fn(async () =>
		Response.json({ connections: [{ id: "neon" }] }),
	);
	vi.stubGlobal("fetch", fetch);
	const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
	await connection.run({ root: "/tmp", args: ["list", "--workspace", "team"] });
	expect(fetch).toHaveBeenCalledWith(
		new URL("https://console.example.test/api/connections"),
		{
			headers: new Headers({
				authorization: "Bearer test-session",
				"x-telos-workspace": "team",
			}),
			redirect: "error",
		},
	);
	expect(JSON.parse(log.mock.lastCall?.[0] ?? "")).toEqual({
		connections: [{ id: "neon" }],
	});
	for (const action of ["set", "unset"])
		await expect(
			connection.run({ root: "/tmp", args: [action, "neon"] }),
		).rejects.toThrow("Telos Console");
	expect(fetch).toHaveBeenCalledTimes(1);
});

it("shows API settings for the selected workspace and reads scoped project data", async () => {
	const fetch = vi.fn(async (url: URL) =>
		Response.json(
			url.pathname.endsWith("/me")
				? {
						user: { email: "owner@example.test" },
						activeWorkspace: { slug: "personal" },
					}
				: url.pathname.endsWith("/workspace/settings")
					? { settings: { awsHostConnectionId: "aws:host" } }
					: {},
		),
	);
	vi.stubGlobal("fetch", fetch);
	const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
	await workspace.run({ root: "/tmp", args: ["status"] });
	expect(JSON.parse(log.mock.lastCall?.[0] ?? "")).toMatchObject({
		workspace: { slug: "personal" },
		settings: { awsHostConnectionId: "aws:host" },
	});
	await config.run({ root: "/tmp", args: ["show", "--project", "notes"] });
	await resource.run({
		root: "/tmp",
		args: ["list", "--env", "dev", "--project", "notes"],
	});
	await provider.run({
		root: "/tmp",
		args: ["list", "--env", "dev", "--project", "notes"],
	});
	await secret.run({
		root: "/tmp",
		args: ["list", "--env", "dev", "--project", "notes"],
	});
	await secret.run({
		root: "/tmp",
		args: ["list", "--project", "notes", "--workspace", "personal"],
	});
	await secret.run({
		root: "/tmp",
		args: ["list", "--shared", "--workspace", "personal"],
	});
	await expect(
		secret.run({
			root: "/tmp",
			args: ["set", "Example", "--env", "dev", "--project", "notes"],
		}),
	).rejects.toThrow("Telos Console");
	expect(fetch.mock.calls.map(([url]) => url.pathname)).toEqual([
		"/api/workspace/settings",
		"/api/me",
		"/api/projects/notes/config",
		"/api/projects/notes/environments/dev/instances",
		"/api/projects/notes/environments/dev/application",
		"/api/projects/notes/environments/dev/secrets",
		"/api/projects/notes/secrets",
		"/api/secrets",
	]);
});
