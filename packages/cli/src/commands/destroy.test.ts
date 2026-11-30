import { afterEach, describe, expect, it, vi } from "vitest";
import { destroy } from "./destroy.ts";

const pr1 = { kind: "preview", name: "pr-1", environment: "dev" } as const;
const destroyStage = vi.fn(async () => undefined);

vi.mock("@telos/compiler", () => ({
	generate: () => ({ manifest: { app: { name: "shop" } } }),
}));
vi.mock("@telos/control-plane", () => ({
	confirmTarget: async (...args: unknown[]) => args[4],
	destroyStage: (...args: unknown[]) => destroyStage(...(args as [])),
	loadConfig: async () => ({ environments: {} }),
	loadHost: async () => ({}),
	readPlan: () => undefined,
	removalSubject: async () => ({
		kind: "absent",
		message: "preview pr-1 of dev does not exist; nothing to remove",
	}),
	stageTarget: async () => pr1,
}));
vi.mock("../console-runner.ts", () => ({
	requireLocalOrConsole: async () => undefined,
	runnerSnapshot: () => ({ runId: "run-1" }),
	runnerTarget: () => pr1,
}));

afterEach(() => {
	vi.restoreAllMocks();
	destroyStage.mockClear();
});

describe("telos destroy", () => {
	it("leaves a console run's removal of something not there to the control plane to complete", async () => {
		vi.spyOn(console, "log").mockImplementation(() => undefined);
		await destroy.run({ root: "/nowhere", args: ["--env", "pr-1", "--yes"] });
		expect(destroyStage).toHaveBeenCalledWith(
			expect.objectContaining({
				stage: "pr-1",
				target: pr1,
				attempt: "run-1",
			}),
		);
	});
});
