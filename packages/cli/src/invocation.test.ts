import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

it("invokes and queues operations across CLI process restarts with structured exit codes", () => {
	const parent = resolve(import.meta.dirname, "../fixtures");
	mkdirSync(parent, { recursive: true });
	const root = mkdtempSync(join(parent, "invocation-"));
	const bin = resolve(import.meta.dirname, "bin/telos.ts");
	const run = (args: string[], input?: string, environment = "local") => {
		const result = spawnSync("bun", [bin, ...args], {
			cwd: root,
			env: { ...process.env, TELOS_ENVIRONMENT: environment },
			input,
			encoding: "utf8",
			timeout: 30_000,
		});
		if (result.error) throw result.error;
		try {
			return { code: result.status, body: JSON.parse(result.stdout) };
		} catch {
			throw new Error(
				`CLI output was not JSON: ${result.stdout}\n${result.stderr}`,
			);
		}
	};
	try {
		writeFileSync(
			join(root, "tsconfig.json"),
			JSON.stringify({ extends: "../../../../tsconfig.base.json" }),
		);
		writeFileSync(
			join(root, "telos.app.ts"),
			`
   import { defineApplication } from "telos/app";
   import { defineModule } from "telos/module";
   import { command, fail, ok } from "telos/api";
   import { rateLimit, lock } from "telos/coordination";
   export const quota = rateLimit("Quota", { limit: 1, windowMs: 60000 });
   export const lease = lock("Lease", { leaseMs: 60000 });
   export const coordinate = command({}, async () => ({
     allowed: (await quota.consume("key")).allowed,
     fence: (await lease.tryAcquire("key"))?.fencingToken.toString() ?? null
   }));
   import { schedule } from "telos/schedules";
   import { currentJob } from "telos/jobs";
   export const echo = command({ background: {}, errors: { negative: 422 } }, async (input: { value: number }) => { console.log("handler log"); return input.value < 0 ? fail("negative") : ok(input.value * 2); });
   export const queued = command({ background: { mode: "required" } }, async (input: { value: number }) => input.value);
   export const occurrence = command({ background: {} }, async (input: { project: string }) => ({ at: currentJob()?.scheduledFor ?? null, project: input.project }));
   const daily = schedule("daily", { command: occurrence, cron: "0 0 * * *", input: { project: "purposa" }, environments: { local: false, staging: { every: "1 minute" } } });
   export default defineApplication({ name: "cli-test", modules: [defineModule({ name: "test", endpoints: { echo, queued, coordinate, occurrence }, schedules: [daily], rateLimits: [quota], locks: [lease] })] });
  `,
		);
		expect(run(["invoke", "--list"]).body.value).toContainEqual(
			expect.objectContaining({ address: "test.echo" }),
		);
		expect(run(["invoke", "test.echo", "--input", "-"], '{"value":2}')).toEqual(
			{ code: 0, body: { ok: true, value: 4 } },
		);
		expect(
			run(["invoke", "test.echo", "--input", "-"], '{"value":-1}'),
		).toMatchObject({ code: 1, body: { kind: "rejected" } });
		expect(
			run(["invoke", "test.echo", "--input", "-"], '{"value":"bad"}'),
		).toMatchObject({ code: 2, body: { kind: "invalid" } });
		const queued = run(
			[
				"invoke",
				"test.echo",
				"--input",
				"-",
				"--background",
				"--key",
				"unique",
			],
			'{"value":3}',
		);
		expect(queued.code).toBe(0);
		const id = queued.body.value.id;
		expect(run(["jobs", "inspect", id]).body.value.status).toBe("pending");
		expect(run(["jobs", "drain"]).body.value).toBe(1);
		expect(run(["jobs", "inspect", id]).body.value).toMatchObject({
			status: "succeeded",
			result: 6,
		});
		expect(
			run(["invoke", "test.queued", "--input", "-"], '{"value":9}'),
		).toMatchObject({ code: 1, body: { error: { code: "queue_required" } } });
		const required = run(
			["invoke", "test.queued", "--input", "-", "--background"],
			'{"value":9}',
		);
		expect(required.code).toBe(0);
		expect(run(["jobs", "drain"]).body.value).toBe(1);
		expect(
			run(["jobs", "inspect", required.body.value.id]).body.value,
		).toMatchObject({ status: "succeeded", result: 9 });

		expect(run(["invoke", "test.coordinate"]).body).toEqual({
			ok: true,
			value: { allowed: true, fence: "1" },
		});
		expect(run(["invoke", "test.coordinate"]).body).toEqual({
			ok: true,
			value: { allowed: false, fence: null },
		});
		expect(run(["schedules", "list"]).body.value).toMatchObject([
			{
				id: "test.daily",
				cadence: false,
				environment: "local",
				overridden: true,
				nextSlot: null,
			},
		]);
		const range = [
			"test.daily",
			"--from",
			"2025-01-01T00:00:00Z",
			"--to",
			"2025-01-02T00:00:00Z",
		];
		expect(
			run(["schedules", "preview", ...range], undefined, "dev").body.value,
		).toMatchObject([
			{ status: "new", scheduledFor: "2025-01-01T00:00:00.000Z" },
		]);
		expect(run(["schedules", "inspect"]).body.value).toEqual([]);
		expect(run(["schedules", "inspect", "test.daily"]).body.value).toEqual([]);
		expect(
			run(["schedules", "inspect", "test.missing"]).body.error.message,
		).toMatch(/Unknown schedule/u);
		const manual = run(["schedules", "run", "test.daily"], undefined, "dev");
		expect(manual.body.value).toMatchObject({
			source: "manual",
			status: "submitted",
		});
		expect(
			run(["jobs", "inspect", manual.body.value.jobId]).body.value.input,
		).toEqual({ project: "purposa" });
		expect(run(["jobs", "drain"]).body.value).toBe(1);
		expect(
			run(["schedules", "backfill", ...range], undefined, "dev").body.value,
		).toMatchObject([{ status: "submitted" }]);
		expect(
			run(["schedules", "inspect", "test.daily"]).body.value,
		).toContainEqual(
			expect.objectContaining({ source: "backfill", jobStatus: "pending" }),
		);
		expect(run(["jobs", "drain"]).body.value).toBe(1);
		expect(
			run(["schedules", "inspect", "test.daily"]).body.value,
		).toMatchObject([
			{ source: "manual", jobStatus: "succeeded" },
			{ source: "backfill", jobStatus: "succeeded" },
		]);

		// Build artifacts must carry the framework database migration and work after bundling.
		const built = spawnSync("bun", [bin, "build"], {
			cwd: root,
			encoding: "utf8",
			timeout: 30_000,
		});
		expect(built.status, built.stderr).toBe(0);
		const deployed = spawnSync(
			"bun",
			[
				"--eval",
				`
   import { migrateDeployed } from "telos/internal/deployed";
   await migrateDeployed({ url: "pglite://" + process.cwd() + "/deployed-jobs", migrations: ".telos/build/databases/TelosJobs/migrations" });
   const coordination = "pglite://" + process.cwd() + "/deployed-coordination";
   await migrateDeployed({ url: coordination, migrations: ".telos/build/databases/TelosCoordination/migrations" });
   process.env.TELOS_BINDINGS = JSON.stringify({ databases: { TelosJobs: { url: "pglite://" + process.cwd() + "/deployed-jobs" }, TelosCoordination: { url: coordination } }, secrets: {}, jobsWorker: false, scheduleEnvironment: "staging" });
   const { app } = await import("./.telos/build/runtimes/application/index.js");
   const result = await app.control({ action: "invoke", operation: "test.echo", input: { value: 7 }, background: true });
   if (!result.ok) throw new Error(JSON.stringify(result));
   const schedules = await app.control({ action: "schedules.list" });
   if (schedules.value?.[0]?.cadence?.everyMs !== 60_000) throw new Error(JSON.stringify(schedules));
   await app.jobs.drain();
   const scheduled = await app.control({ action: "schedules.inspect", schedule: "test.daily" });
   const occurrence = scheduled.value?.[0];
   if (!occurrence || occurrence.jobStatus !== "succeeded") throw new Error(JSON.stringify(scheduled));
   const job = await app.jobs.inspect(occurrence.jobId);
   if (job.result.at !== occurrence.scheduledFor || job.result.project !== "purposa") throw new Error(JSON.stringify(job));
   const coordinated = await app.control({ action: "invoke", operation: "test.coordinate" });
   console.log(JSON.stringify({ job: await app.jobs.inspect(result.value.id), coordinated }));
   await app.dispose();
  `,
			],
			{
				cwd: root,
				env: { ...process.env, TELOS_ENVIRONMENT: undefined },
				encoding: "utf8",
				timeout: 30_000,
			},
		);
		expect(deployed.status, deployed.stderr).toBe(0);
		expect(
			JSON.parse(deployed.stdout.trim().split("\n").at(-1) ?? "null"),
		).toMatchObject({
			job: { status: "succeeded", result: 14 },
			coordinated: { ok: true, value: { allowed: true, fence: "1" } },
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 120_000);
