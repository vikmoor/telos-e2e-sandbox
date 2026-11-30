import type { Host } from "telos/platform";
import { withFixtures } from "telos/platform/fixtures";
import { port } from "telos/port";

export type { Host } from "telos/platform";

/**
 * The control-plane host: multi-tenant Postgres storage scoped by the active
 * workspace (`currentWorkspaceId()`), with envelope-encrypted secrets via
 * `vaultPort`. Under `telos dev` with `TELOS_CONSOLE_DEMO=1`, serves the
 * seeded in-memory demo workspace. Tests get the real Postgres host (PGlite)
 * wrapped with test fixtures unless a test explicitly supplies `memoryHost()`.
 */
export const hostPort = port<Host>("Host", {
	default: async () => (await import("./host.postgres.ts")).postgresHost(),
	local: async () => {
		if (process.env.TELOS_CONSOLE_DEMO === "1")
			return (await import("./demo.ts")).demoHost();
		return (await import("./host.postgres.ts")).postgresHost();
	},
	test: async () =>
		withFixtures((await import("./host.postgres.ts")).postgresHost()),
});
