import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

it("invokes and queues operations across CLI process restarts with structured exit codes", () => {
	const parent = resolve(import.meta.dirname, "../fixtures");
	mkdirSync(parent, { recursive: true });
	const root = mkdtempSync(join(parent, "invocation-"));
	const bin = resolve(import.meta.dirname, "bin/telos.ts");
	const run = (args: string[], input?: string) => {
		const result = spawnSync("bun", [bin, ...args], {
			cwd: root,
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
   import { api, fail, ok } from "telos/api";
   export const echo = api({ mode: "command", background: {}, errors: { negative: 422 } }, async (input: { value: number }) => { console.log("handler log"); return input.value < 0 ? fail("negative") : ok(input.value * 2); });
   export const queued = api({ mode: "command", background: { mode: "required" } }, async (input: { value: number }) => input.value);
   export default defineApplication({ name: "cli-test", modules: [defineModule({ name: "test", endpoints: { echo, queued } })] });
  `,
		);
		expect(run(["invoke", "--list"]).body.value[0].address).toBe("test.echo");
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
   process.env.TELOS_BINDINGS = JSON.stringify({ databases: { TelosJobs: { url: "pglite://" + process.cwd() + "/deployed-jobs" } }, secrets: {}, jobsWorker: false });
   const { app } = await import("./.telos/build/runtimes/application/index.js");
   const result = await app.control({ action: "invoke", operation: "test.echo", input: { value: 7 }, background: true });
   if (!result.ok) throw new Error(JSON.stringify(result));
   await app.jobs.drain();
   console.log(JSON.stringify(await app.jobs.inspect(result.value.id)));
   await app.dispose();
  `,
			],
			{ cwd: root, encoding: "utf8", timeout: 30_000 },
		);
		expect(deployed.status, deployed.stderr).toBe(0);
		expect(
			JSON.parse(deployed.stdout.trim().split("\n").at(-1) ?? "null"),
		).toMatchObject({
			status: "succeeded",
			result: 14,
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 120_000);
