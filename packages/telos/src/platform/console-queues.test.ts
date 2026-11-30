import { describe, expect, it } from "vitest";
import { WORKER_PASS, workerPassProblem } from "./console.ts";
import { CONSOLE_QUEUES, consoleWorkProblem } from "./console-queues.ts";

/** Only what `consoleWorkProblem` reads: the console's two queues. */
const host = (jobs: unknown[], runs: unknown[]) => ({
	secrets: {
		list: async () => [],
		get: async (project: string, stage: string, name: string) =>
			project === CONSOLE_QUEUES.project && stage === CONSOLE_QUEUES.stage
				? JSON.stringify(name === CONSOLE_QUEUES.runs ? runs : jobs)
				: undefined,
		set: async () => undefined,
		unset: async () => undefined,
		compareAndSet: async () => false,
	},
});
const ref = {
	kind: "database",
	name: "Billing",
	owner: { kind: "environment", name: "prod" },
} as const;

describe("consoleWorkProblem", () => {
	it("sees a job in flight on the instance", async () => {
		for (const job of [
			{
				id: "job-1",
				project: "shop",
				owner: { kind: "environment", name: "prod" },
				kind: "database",
				name: "Billing",
				action: "adopt",
				status: "queued",
			},
			{
				id: "job-2",
				project: "shop",
				owner: { kind: "environment", name: "prod" },
				kind: "database",
				name: "Billing",
				action: "create",
				status: "running",
			},
		])
			expect(await consoleWorkProblem(host([job], []), "shop", ref)).toMatch(
				/The console has (adopt|create) queued or running on database Billing in prod/u,
			);
	});

	it("sees a running deploy of the project", async () => {
		expect(
			await consoleWorkProblem(
				host(
					[],
					[
						{
							status: "running",
							request: { project: "shop", target: ref.owner },
						},
					],
				),
				"shop",
				ref,
			),
		).toMatch(/A deploy of shop is running/u);
	});

	it("refuses a queue in another shape", async () => {
		await expect(
			consoleWorkProblem(
				host([], [{ status: "running", request: { project: "shop" } }]),
				"shop",
				ref,
			),
		).rejects.toThrow(/cannot be read/u);
	});

	it("lets finished work, other instances, other projects, and queued deploys be", async () => {
		expect(
			await consoleWorkProblem(
				host(
					[
						{
							id: "job-3",
							project: "shop",
							owner: { kind: "environment", name: "prod" },
							kind: "database",
							name: "Billing",
							action: "forget",
							status: "failed",
						},
						{
							id: "job-4",
							project: "shop",
							owner: { kind: "environment", name: "dev" },
							kind: "database",
							name: "Billing",
							action: "adopt",
							status: "queued",
						},
						{
							id: "job-5",
							project: "other",
							owner: { kind: "environment", name: "prod" },
							kind: "database",
							name: "Billing",
							action: "adopt",
							status: "queued",
						},
					],
					[
						{
							status: "queued",
							request: { project: "shop", target: ref.owner },
						},
						{
							status: "running",
							request: { project: "other", target: ref.owner },
						},
					],
				),
				"shop",
				ref,
			),
		).toBeUndefined();
	});
});

describe("a worker pass", () => {
	it("is stopped well before its lease lets another in, and claims nothing it cannot start in time", () => {
		expect(workerPassProblem(WORKER_PASS)).toBeUndefined();
		expect(workerPassProblem({ ...WORKER_PASS, leaseSeconds: 130 })).toMatch(
			/must outlast its timeout/u,
		);
		expect(workerPassProblem({ ...WORKER_PASS, startBySeconds: 100 })).toMatch(
			/stops claiming work/u,
		);
	});
});
