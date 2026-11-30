import { createHash } from "node:crypto";
import { forgetConfig, overrideConfig } from "@telos/control-plane";
import type { TelosConfig } from "telos/platform";
import { afterEach, expect, it, vi } from "vitest";
import { setup } from "./commands/setup.ts";
import {
	requireLocalOrConsole,
	runnerSnapshot,
	runnerTarget,
} from "./console-runner.ts";

afterEach(() => {
	vi.unstubAllEnvs();
	forgetConfig("/console-runner-test");
});

it("rejects a changed snapshot before any deploy can run", () => {
	const config = { version: 5, environments: {} };
	const snapshot = {
		project: "shop",
		runId: "run-one",
		sha: "commit-one",
		config,
		configRevision: createHash("sha256")
			.update(JSON.stringify(config))
			.digest("hex"),
	};
	vi.stubEnv("TELOS_CONSOLE_SNAPSHOT", JSON.stringify(snapshot));
	expect(runnerSnapshot()).toEqual(snapshot);
	vi.stubEnv(
		"TELOS_CONSOLE_SNAPSHOT",
		JSON.stringify({
			...snapshot,
			config: { ...config, updatedAt: "changed" },
		}),
	);
	expect(() => runnerSnapshot()).toThrow("Invalid console deployment snapshot");
});

it("hands the run's target to the worker as resolved, and refuses a deploy or removal without one", () => {
	const config = { version: 5, environments: {} };
	const old = {
		project: "shop",
		runId: "run-one",
		sha: "commit-one",
		config,
		configRevision: createHash("sha256")
			.update(JSON.stringify(config))
			.digest("hex"),
	};
	// An inspection's snapshot carries no target: it deploys nothing.
	vi.stubEnv("TELOS_CONSOLE_SNAPSHOT", JSON.stringify(old));
	expect(() => runnerTarget("deploy")).toThrow(
		"This console job's snapshot names no target to deploy",
	);
	const target = { kind: "preview", name: "pr-7", environment: "staging" };
	vi.stubEnv(
		"TELOS_CONSOLE_SNAPSHOT",
		JSON.stringify({ ...old, action: "destroy", target }),
	);
	expect(runnerTarget("destroy")).toEqual(target);
	expect(() => runnerTarget("deploy")).toThrow(
		"This console run is a destroy, not a deploy.",
	);
	for (const malformed of [
		{ action: "deploy", target: { kind: "preview" } },
		{ target },
		{ action: "deploy" },
	]) {
		vi.stubEnv(
			"TELOS_CONSOLE_SNAPSHOT",
			JSON.stringify({ ...old, ...malformed }),
		);
		expect(() => runnerSnapshot()).toThrow(
			"Invalid console deployment snapshot",
		);
	}
	vi.stubEnv("TELOS_CONSOLE_SNAPSHOT", "");
	expect(runnerTarget("deploy")).toBeUndefined();
});

it("allows local CLI deployment and refuses hosted deployment outside the console", async () => {
	vi.stubEnv("TELOS_CONSOLE_SNAPSHOT", "");
	overrideConfig("/console-runner-test", {
		environments: {
			dev: { provider: { name: "local", supports: [] } },
			production: { provider: { name: "aws", supports: [] } },
		},
	} as TelosConfig);
	await expect(
		requireLocalOrConsole("/console-runner-test", "dev"),
	).resolves.toBeUndefined();
	await expect(
		requireLocalOrConsole("/console-runner-test", "production"),
	).rejects.toThrow("Hosted deployments are managed by Telos Console");
});

it("redirects AWS setup to the console before provisioning anything", async () => {
	vi.stubEnv("TELOS_CONSOLE_SNAPSHOT", "");
	overrideConfig("/console-runner-test", { environments: {} });
	await expect(
		setup.run({
			root: "/console-runner-test",
			args: [
				"--host",
				"aws",
				"--env",
				"production",
				"--region",
				"us-east-1",
				"--yes",
			],
		}),
	).rejects.toThrow("Hosted environments are managed in Telos Console");
});

it("materializes only the environment a run's target needs, and everything for a job with none", async () => {
	const { runnerEnvironment } = await import("./console-runner.ts");
	const config = { version: 5, environments: {} } as const;
	const inspection = {
		project: "shop",
		runId: "run-one",
		sha: "commit-one",
		config,
		configRevision: createHash("sha256")
			.update(JSON.stringify(config))
			.digest("hex"),
	};
	const preview = {
		kind: "preview",
		name: "pr-3",
		environment: "dev",
	} as const;
	const removal = {
		...inspection,
		action: "destroy",
		target: preview,
	} as const;
	vi.stubEnv("TELOS_CONSOLE_SNAPSHOT", JSON.stringify(removal));
	expect(runnerEnvironment(removal, { name: "destroy" })).toBe("dev");
	expect(runnerEnvironment(removal, { name: "test" })).toBe("dev");
	vi.stubEnv("TELOS_CONSOLE_SNAPSHOT", JSON.stringify(inspection));
	expect(runnerEnvironment(inspection, { name: "catalog" })).toBeUndefined();
	expect(() => runnerEnvironment(inspection, { name: "deploy" })).toThrow(
		"names no target to deploy",
	);
});
