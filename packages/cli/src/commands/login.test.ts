import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearStoredAuth, login, readStoredAuth } from "./login.ts";

let tempDir: string | undefined;

afterEach(() => {
	vi.unstubAllEnvs();
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
		tempDir = undefined;
	}
});

describe("telos login (Better Auth device flow)", () => {
	it("completes device authorization, polls until approved, and saves ~/.telos/auth.json", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "telos-login-test-"));
		const authFile = join(tempDir, "auth.json");
		vi.stubEnv("TELOS_AUTH_FILE", authFile);

		let polls = 0;
		const fakeFetch = async (input: string): Promise<Response> => {
			if (input.endsWith("/api/auth/device/code")) {
				return Response.json({
					device_code: "dev_code_123",
					user_code: "ABCD-EFGH",
					verification_uri: "/#/device",
					expires_in: 600,
					interval: 0.01,
				});
			}
			if (input.endsWith("/api/auth/device/token")) {
				polls++;
				if (polls === 1) {
					return Response.json(
						{ error: "authorization_pending" },
						{ status: 400 },
					);
				}
				return Response.json({ access_token: "sess_tok_999" });
			}
			if (input.endsWith("/api/me")) {
				return Response.json({
					user: { id: "u1", email: "dev@acme.test", name: "Dev" },
					activeWorkspace: { slug: "acme" },
				});
			}
			return new Response("not found", { status: 404 });
		};

		const stored = await login({
			consoleUrl: "https://console.telos.dev",
			browser: false,
			fetch: fakeFetch,
		});
		expect(polls).toBe(2);
		expect(stored.token).toBe("sess_tok_999");
		expect(stored.workspaceSlug).toBe("acme");
		expect(readStoredAuth()).toEqual(stored);

		clearStoredAuth();
		expect(readStoredAuth()).toBeUndefined();
	});
});
