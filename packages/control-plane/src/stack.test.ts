import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	isolateAwsStateCredentials,
	restoreStackConfig,
	withAwsStateProfile,
} from "./stack.ts";

describe("stack AWS state credential isolation", () => {
	it("isolates explicit AWS state STS env vars into a dedicated named profile so deploy credentials stay intact", () => {
		const dir = mkdtempSync(join(tmpdir(), "telos-stack-test-"));
		try {
			const isolated = isolateAwsStateCredentials(dir, {
				backendUrl:
					"s3://telos-managed-bucket/workspaces/ws_1/state/notes/dev?region=us-east-2",
				secretsProvider: "awskms://alias/telos?region=us-east-2",
				env: {
					AWS_REGION: "us-east-2",
					AWS_ACCESS_KEY_ID: "ASIASTATEKEY",
					AWS_SECRET_ACCESS_KEY: "state-secret",
					AWS_SESSION_TOKEN: "state-token",
					CUSTOM_VAR: "keep-me",
				},
			});

			expect(isolated.stateProfile).toBe("telos-state");
			expect(isolated.backendUrl).toBe(
				"s3://telos-managed-bucket/workspaces/ws_1/state/notes/dev?region=us-east-2&awssdk=v2&profile=telos-state",
			);
			expect(isolated.secretsProvider).toBe(
				"awskms://alias/telos?region=us-east-2&awssdk=v2&profile=telos-state",
			);
			expect(isolated.env.AWS_ACCESS_KEY_ID).toBeUndefined();
			expect(isolated.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
			expect(isolated.env.AWS_SESSION_TOKEN).toBeUndefined();
			expect(isolated.env.AWS_REGION).toBeUndefined();
			expect(isolated.env.CUSTOM_VAR).toBe("keep-me");
			expect(isolated.env.AWS_SHARED_CREDENTIALS_FILE).toBe(
				join(dir, ".telos-state-credentials"),
			);

			const creds = readFileSync(
				isolated.env.AWS_SHARED_CREDENTIALS_FILE as string,
				"utf8",
			);
			expect(creds).toContain("[telos-state]");
			expect(creds).toContain("aws_access_key_id = ASIASTATEKEY");
			expect(creds).toContain("aws_secret_access_key = state-secret");
			expect(creds).toContain("aws_session_token = state-token");
			expect(creds).toContain("region = us-east-2");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("leaves local and profile-based state locations untouched", () => {
		const dir = mkdtempSync(join(tmpdir(), "telos-stack-test-"));
		try {
			const local = isolateAwsStateCredentials(dir, {
				backendUrl: "file:///tmp/state",
				env: { PULUMI_CONFIG_PASSPHRASE: "local" },
			});
			expect(local.stateProfile).toBeUndefined();
			expect(local.backendUrl).toBe("file:///tmp/state");
			expect(local.env).toEqual({ PULUMI_CONFIG_PASSPHRASE: "local" });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rewrites restored awskms secretsprovider URLs to use the isolated state profile", async () => {
		const dir = mkdtempSync(join(tmpdir(), "telos-stack-test-"));
		try {
			const restored = await restoreStackConfig({
				workDir: dir,
				project: "notes",
				stack: "dev",
				stateProfile: "telos-state",
				state: {
					backendUrl: "s3://bucket/state/notes/dev?region=us-east-2",
					env: {},
					readObject: async () =>
						JSON.stringify({
							checkpoint: {
								latest: {
									secrets_providers: {
										state: {
											url: "awskms://alias/telos?region=us-east-2",
											encryptedkey: "AQICAHh...",
										},
									},
								},
							},
						}),
				},
			});
			expect(restored).toBe(true);
			const yaml = readFileSync(join(dir, "Pulumi.dev.yaml"), "utf8");
			expect(yaml).toContain(
				`secretsprovider: ${withAwsStateProfile("awskms://alias/telos?region=us-east-2", "telos-state")}`,
			);
			expect(yaml).toContain("encryptedkey: AQICAHh...");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
