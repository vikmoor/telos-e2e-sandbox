import type { ConfigDocument } from "telos/platform";
import { putStoredReceipt } from "telos/platform/fixtures";
import { useTestApp } from "telos/testing";
import { beforeEach, expect, it } from "vitest";
import { FakeExecutor } from "~registry/ports/executor/executor.fake.ts";
import { FakeGitHub } from "~registry/ports/github/github.fake.ts";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import {
	call,
	catalogOf,
	readyDatabase,
	receiptOf,
	SESSION_KEY,
	seedInspection,
} from "~registry/testing/support.ts";
import { documentRevision } from "../config/settings.ts";
import { connections, githubStore } from "../connections/store.ts";
import type { Run } from "../deploys/runs.ts";
import { listRuns } from "../deploys/runs.ts";
import { saveProject } from "../projects/projects.ts";

/**
 * What the canvas compares to say what waits on the next deploy: what each
 * service ran on at the live deploy, and what each declared name was
 * answered by, beside what the settings say now.
 */

const host = memoryHost();
const gh = new FakeGitHub();
const runner = new FakeExecutor();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { Host: host, GitHub: gh, Executor: runner },
});
const config: ConfigDocument = {
	version: 5,
	environments: {
		production: {
			branch: "main",
			deploy: "manual",
			provider: { aws: { region: "us-east-1" } },
		},
	},
};
const sync = () => call(app, "POST", "/workspace/sync", {});
const application = "/projects/shop/environments/production/application";
type Target = {
	provider: string;
	region: string;
	memoryMb: number | null;
	source: string;
};
type Service = {
	name: string;
	kind: string;
	target: Target | null;
	deployedTarget: Target | null;
};
type Binding = { declared: string; resource: string; deployed: string | null };
const services = async () =>
	(
		await call<{ services: Service[]; revision: string }>(
			app,
			"GET",
			application,
		)
	).body;
const bindings = async () =>
	(
		await call<{ bindings: Binding[] }>(
			app,
			"GET",
			"/projects/shop/environments/production/instances",
		)
	).body.bindings;

beforeEach(async () => {
	Object.assign(host, memoryHost());
	Object.assign(gh, new FakeGitHub());
	Object.assign(runner, new FakeExecutor());
	connections.reset();
	await call(app, "POST", "/github/complete", { code: "good-code" });
	await githubStore.saveInstallation({
		id: 77,
		account: "acme",
		at: "2026-01-01T00:00:00.000Z",
	});
	await saveProject({
		name: "shop",
		repository: "acme/shop",
		directory: "examples/shop",
	});
	await host.records.putConfig("shop", structuredClone(config));
	await readyDatabase(host, "shop", "production", "Shop");
	gh.heads["acme/shop:main"] = "one";
	await seedInspection(
		host,
		{
			project: "shop",
			repository: "acme/shop",
			directory: "examples/shop",
			sha: "one",
		},
		catalogOf({ fingerprint: "fp-one" }),
	);
});

/** Deploy production by hand and finish it as its build would. */
async function deploy(): Promise<Run> {
	expect(
		(await call(app, "POST", "/projects/shop/environments/production/deploy"))
			.status,
	).toBe(200);
	await sync();
	const run = (await listRuns())[0];
	if (run?.status !== "running" || !run.buildId)
		throw new Error("Deploy did not start");
	await putStoredReceipt(
		host.records,
		"shop",
		receiptOf({
			stage: "production",
			runId: run.id,
			commit: "one",
			documentRevision: documentRevision(run.request.config),
			catalogFingerprint: "fp-one",
		}),
	);
	runner.finish(run.buildId, { status: "succeeded" });
	await sync();
	return run;
}

it("says what each service ran on at the live deploy, so a saved change shows as waiting on the next", async () => {
	// Before any deploy nothing ran anywhere.
	expect((await services()).services[0]?.deployedTarget ?? null).toBeNull();
	await deploy();
	const before = await services();
	const runtime = before.services.find((s) => s.kind === "runtime");
	expect(runtime?.deployedTarget).toMatchObject({
		provider: "aws",
		region: "us-east-1",
		memoryMb: null,
		source: "environment",
	});
	expect(runtime?.target).toMatchObject(runtime?.deployedTarget ?? {});
	expect(
		(
			await call(
				app,
				"PUT",
				"/projects/shop/environments/production/services/runtimes/application",
				{
					provider: "aws",
					connection: "",
					region: "us-east-1",
					memoryMb: 2048,
					revision: before.revision,
				},
			)
		).status,
	).toBe(200);
	const after = (await services()).services.find((s) => s.kind === "runtime");
	expect(after?.target).toMatchObject({ memoryMb: 2048, source: "own" });
	// The live deploy's own settings are unchanged by the edit.
	expect(after?.deployedTarget).toMatchObject({
		memoryMb: null,
		source: "environment",
	});
});

it("knows nothing of what ran when the live deploy was not the console's", async () => {
	await putStoredReceipt(
		host.records,
		"shop",
		receiptOf({ stage: "production" }),
	);
	const runtime = (await services()).services.find((s) => s.kind === "runtime");
	expect(runtime?.deployedTarget).toBeNull();
});

it("says which database answered each declared name at the live deploy", async () => {
	expect(await bindings()).toEqual([
		expect.objectContaining({
			declared: "Shop",
			resource: "Shop",
			deployed: null,
		}),
	]);
	await deploy();
	await readyDatabase(host, "shop", "production", "Archive");
	const saved = await call(
		app,
		"PUT",
		"/projects/shop/environments/production/bindings",
		{
			databases: { Shop: "Archive" },
			revision: documentRevision(await host.records.getConfig("shop")),
		},
	);
	expect(saved.status).toBe(200);
	expect(await bindings()).toEqual([
		expect.objectContaining({
			declared: "Shop",
			resource: "Archive",
			deployed: "Shop",
		}),
	]);
});
