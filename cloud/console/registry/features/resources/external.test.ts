import {
	adoptExternalResource,
	type ConfigDocument,
	type DeploymentReceipt,
	insertProject,
	RESOURCE_ACCESS_STAGE,
	SEALED_JOB_INPUT_STAGE,
	sealAccessGeneration,
	sealJobInput,
	writeConnection,
} from "telos/platform";
import { putStoredReceipt, readResourceAccess } from "telos/platform/fixtures";
import { useTestApp } from "telos/testing";
import { beforeAll, expect, it } from "vitest";
import { FakeExecutor } from "~registry/ports/executor/executor.fake.ts";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import { FakeProbe } from "~registry/ports/probe/probe.fake.ts";
import { call, SESSION_KEY } from "~registry/testing/support.ts";
import { listResourceJobs, type ResourceJob } from "./jobs.ts";

/**
 * Work on an external database goes through the same queue as work on
 * Telos's own instances: one job per instance, none while a deploy of the
 * project runs, and what the request checked is checked again when the
 * worker does it.
 */

const host = memoryHost();
const runner = new FakeExecutor();
const probes = new FakeProbe();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { Host: host, Executor: runner, Probe: probes },
});

const AT = "2026-11-17T00:00:00.000Z";
const sync = () => call(app, "POST", "/workspace/sync", {});
const instances = (environment: string) =>
	`/projects/ledger/environments/${environment}/instances`;
const sealed = () => host.secrets.list("ledger", SEALED_JOB_INPUT_STAGE);
const jobsOn = async (name: string) =>
	(await listResourceJobs()).filter(
		(job) => job.project === "ledger" && job.name === name,
	);

const external = (environment: string, name: string, url: string) =>
	call<{
		job: { id: string; action: string; status: string } | null;
		error?: { code: string; message: string };
	}>(app, "POST", instances(environment), {
		kind: "database",
		name,
		provider: "external",
		url,
	});
const remove = (environment: string, name: string) =>
	call<{
		job: { action: string; status: string } | null;
		error?: { message: string };
	}>(app, "POST", `${instances(environment)}/database/${name}/delete`, {
		confirm: name,
	});

const config: ConfigDocument = {
	version: 5,
	environments: { prod: { provider: { aws: { region: "us-east-2" } } } },
	updatedAt: AT,
};

/** A deploy of `ledger` the worker has started and whose build is still running. */
async function runningDeploy(id: string): Promise<void> {
	runner.states.set(`build-${id}`, { status: "running" });
	await host.secrets.set(
		"telos-console",
		"deploys",
		"RunsV3",
		JSON.stringify([
			{
				id,
				createdAt: AT,
				status: "running",
				startedAt: AT,
				buildId: `build-${id}`,
				trigger: { kind: "manual" },
				request: {
					project: "ledger",
					target: { kind: "environment", name: "prod" },
					action: "deploy",
					origin: "manual",
					source: { repository: "acme/ledger", directory: ".", sha: "abc" },
					config,
					settingsRevision: "r",
				},
			},
		]),
	);
}

beforeAll(async () => {
	await insertProject(host, { name: "ledger", createdAt: AT });
	await writeConnection(host, {
		id: "neon",
		provider: "neon",
		status: "connected",
		createdAt: AT,
		credential: { type: "api-key", value: "key" },
	});
});

it("waits for a running deploy, then refuses to forget a database that deploy came to use", async () => {
	const url = "postgres://app:pw@ledger.internal.test:5432/ledger";
	expect((await external("prod", "Ledger", url)).status).toBe(200);
	await sync();
	const ref = {
		kind: "database",
		name: "Ledger",
		owner: { kind: "environment", name: "prod" },
	} as const;
	expect(await readResourceAccess(host, "ledger", ref)).toEqual({ url });
	// A first deploy is running: nothing has recorded that it uses Ledger yet, so the request is accepted.
	await runningDeploy("run-1");
	const forgetting = await remove("prod", "Ledger");
	expect(forgetting.status).toBe(200);
	expect(forgetting.body.job).toMatchObject({
		action: "forget",
		status: "queued",
	});
	// While the deploy runs, the forget is not done: the deploy can still read the connection.
	await sync();
	expect((await jobsOn("Ledger"))[0]).toMatchObject({
		action: "forget",
		status: "queued",
	});
	expect(await readResourceAccess(host, "ledger", ref)).toEqual({ url });
	// The deploy finishes, using it.
	const receipt: DeploymentReceipt = {
		runId: "run-1",
		version: 1,
		application: "ledger",
		stage: "prod",
		provider: "aws",
		deployedAt: AT,
		catalogFingerprint: "fp",
		runtimes: [],
		target: ref.owner,
		databases: [
			{ name: "Ledger", resource: "Ledger", instance: ref, generation: "g1" },
		],
		webApps: [],
	};
	await putStoredReceipt(host.records, "ledger", receipt);
	runner.finish("build-run-1", { status: "succeeded" });
	await sync();
	// The worker asked the deletion rule again: the deployed application uses it now.
	const [job] = await jobsOn("Ledger");
	expect(job).toMatchObject({ action: "forget", status: "failed" });
	expect(job?.status === "failed" && job.error).toMatch(
		/Ledger is used by the deployed application in prod \(as Ledger\)/u,
	);
	expect(
		await host.records.getResource("ledger", "prod", "database", "Ledger"),
	).toBeDefined();
	expect(await readResourceAccess(host, "ledger", ref)).toEqual({ url });
	// The page says so, and the database is still ready.
	const listed = await call<{
		resources: { name: string; status: string; job: { action: string } }[];
	}>(app, "GET", instances("prod"));
	expect(listed.body.resources).toMatchObject([
		{ name: "Ledger", status: "ready", job: { action: "forget" } },
	]);
	await host.records.deleteReceipt("ledger", "prod");
	await host.secrets.set("telos-console", "deploys", "RunsV3", "[]");
});

it("gives adopting and creating one name one winner", async () => {
	// A create is queued first: recording an external database of that name is refused, and nothing stays sealed.
	const created = await call<{ job: { status: string } }>(
		app,
		"POST",
		instances("qa"),
		{
			kind: "database",
			name: "Shared",
			provider: "neon",
			region: "aws-us-east-2",
			connection: "neon",
		},
	);
	expect(created.status).toBe(200);
	const second = await external("qa", "Shared", "postgres://u:p@h.test/db");
	expect(second.status).toBe(409);
	expect(await sealed()).toEqual([]);
	// The other way round: an adopt is queued first and the create is refused.
	expect(
		(await external("qa", "Other", "postgres://u:p@h.test/db")).status,
	).toBe(200);
	const create = await call(app, "POST", instances("qa"), {
		kind: "database",
		name: "Other",
		provider: "neon",
		region: "aws-us-east-2",
		connection: "neon",
	});
	expect(create.status).toBe(409);
	expect(await jobsOn("Other")).toHaveLength(1);
	expect(await sealed()).toHaveLength(1);
});

it("checks again when it runs: a database Telos created in the meantime is not turned into an external one, and the sealed URL goes", async () => {
	const url = "postgres://u:p@late.internal.test/db";
	expect((await external("ops", "Late", url)).status).toBe(200);
	// Telos creates Late outside the console's queue (the CLI) before the worker gets to it.
	await host.records.putResource("ledger", {
		kind: "database",
		name: "Late",
		owner: { kind: "environment", name: "ops" },
		provider: { neon: { region: "aws-us-east-2", connection: "neon" } },
		status: "ready",
		generation: "g1",
		createdAt: AT,
		updatedAt: AT,
	});
	await sync();
	const [job] = await jobsOn("Late");
	expect(job).toMatchObject({ action: "adopt", status: "failed" });
	expect(job?.status === "failed" && job.error).toMatch(/created by Telos/u);
	expect(
		(await host.records.getResource("ledger", "ops", "database", "Late"))
			?.provider,
	).toEqual({ neon: { region: "aws-us-east-2", connection: "neon" } });
	// Sealed input goes on failure as on success.
	expect(await sealed()).toEqual([]);
});

it("shows a failed first recording with why, and nothing to remove", async () => {
	const url = "postgres://u:p@gone.internal.test/db";
	expect((await external("ops", "Gone", url)).status).toBe(200);
	// Its sealed input is lost before the worker runs it.
	const [job] = await jobsOn("Gone");
	await host.secrets.unset("ledger", SEALED_JOB_INPUT_STAGE, job?.id ?? "");
	await sync();
	const listed = await call<{
		resources: {
			name: string;
			status: string;
			error?: string;
			provider: string;
			retry: { create: boolean; remove: boolean };
			job: { action: string; status: string };
		}[];
	}>(app, "GET", instances("ops"));
	expect(listed.body.resources.find((r) => r.name === "Gone")).toMatchObject({
		status: "failed",
		provider: "external",
		error:
			"The connection URL entered for this is no longer held. Enter it again.",
		retry: { create: false, remove: false },
		job: { action: "adopt", status: "failed" },
	});
	// Entering it again records it.
	expect((await external("ops", "Gone", url)).status).toBe(200);
	await sync();
	expect(
		(await host.records.getResource("ledger", "ops", "database", "Gone"))
			?.status,
	).toBe("ready");
});

it("does a job cut short again from its sealed input, without asking for the URL again", async () => {
	const url = "postgres://u:p@again.internal.test/db";
	const ref = {
		kind: "database",
		name: "Again",
		owner: { kind: "environment", name: "ops" },
	} as const;
	// A worker claimed the job and recorded the database, then stopped before it could say so.
	await sealJobInput(host, "ledger", "job-again", { url }, new Date(AT));
	await adoptExternalResource(
		host,
		"ledger",
		{ ...ref, access: { url } },
		new Date(AT),
	);
	const stored = JSON.parse(
		(await host.secrets.get("telos-console", "deploys", "ResourceJobs")) ??
			"[]",
	) as ResourceJob[];
	await host.secrets.set(
		"telos-console",
		"deploys",
		"ResourceJobs",
		JSON.stringify([
			{
				id: "job-again",
				project: "ledger",
				owner: ref.owner,
				kind: "database",
				name: "Again",
				action: "adopt",
				input: "job-again",
				createdAt: AT,
				status: "running",
				startedAt: AT,
			},
			...stored,
		]),
	);
	await sync();
	expect((await jobsOn("Again"))[0]).toMatchObject({
		action: "adopt",
		status: "succeeded",
	});
	expect(await readResourceAccess(host, "ledger", ref)).toEqual({ url });
	expect(await sealed()).not.toContain("job-again");
});

it("removes sealed inputs left without a job once they are old, and keeps a fresh one", async () => {
	await sealJobInput(
		host,
		"ledger",
		"orphan-old",
		{ url: "postgres://u:p@h.test/db" },
		new Date("2020-01-01T00:00:00.000Z"),
	);
	await sealJobInput(
		host,
		"ledger",
		"orphan-new",
		{ url: "postgres://u:p@h.test/db" },
		new Date(),
	);
	await sync();
	const left = await sealed();
	expect(left).not.toContain("orphan-old");
	expect(left).toContain("orphan-new");
	await host.secrets.unset("ledger", SEALED_JOB_INPUT_STAGE, "orphan-new");
});

it("sweeps old sealed inputs and access generations in a project with no resource job on record", async () => {
	await insertProject(host, { name: "quiet", createdAt: AT });
	const old = new Date("2020-01-01T00:00:00.000Z");
	await sealJobInput(
		host,
		"quiet",
		"never-queued",
		{ url: "postgres://q" },
		old,
	);
	await sealAccessGeneration(
		host,
		"quiet",
		{
			kind: "database",
			name: "Gone",
			owner: { kind: "environment", name: "prod" },
		},
		{ url: "postgres://q" },
		old,
	);
	expect(
		(await listResourceJobs()).filter((job) => job.project === "quiet"),
	).toEqual([]);
	await sync();
	expect(await host.secrets.list("quiet", SEALED_JOB_INPUT_STAGE)).toEqual([]);
	expect(await host.secrets.list("quiet", RESOURCE_ACCESS_STAGE)).toEqual([]);
});

/** The next write of the resource job queue fails: after it commits (`committed`), or before. */
function failNextQueueWrite(committed: boolean): void {
	const original = host.secrets.compareAndSet;
	host.secrets.compareAndSet = async (
		project,
		stage,
		name,
		expected,
		value,
	) => {
		if (name !== "ResourceJobs")
			return original(project, stage, name, expected, value);
		host.secrets.compareAndSet = original;
		if (committed) await original(project, stage, name, expected, value);
		throw new Error("connection reset");
	};
}

it("runs an external job whose queue write committed but whose answer was lost, from its sealed input", async () => {
	const url = "postgres://u:p@lost.internal.test/db";
	const ref = {
		kind: "database",
		name: "Lost",
		owner: { kind: "environment", name: "ops" },
	} as const;
	failNextQueueWrite(true);
	const queued = await external("ops", "Lost", url);
	expect(queued.body.job).toMatchObject({ action: "adopt", status: "queued" });
	const id = queued.body.job?.id ?? "";
	// Queued: its input is kept for it.
	expect(await sealed()).toContain(id);
	await sync();
	expect((await jobsOn("Lost"))[0]).toMatchObject({ status: "succeeded" });
	expect(await readResourceAccess(host, "ledger", ref)).toEqual({ url });
	expect(await sealed()).not.toContain(id);
});

it("keeps the sealed input of an external job whose queue write is not known to have committed", async () => {
	const before = new Set(await sealed());
	failNextQueueWrite(false);
	const refused = await external(
		"ops",
		"Unknown",
		"postgres://u:p@unknown.internal.test/db",
	);
	expect(refused.body.job ?? null).toBeNull();
	expect(await jobsOn("Unknown")).toEqual([]);
	// Never removed while a job may need it: the sweep collects it once it is old enough.
	const kept = (await sealed()).filter((name) => !before.has(name));
	expect(kept).toHaveLength(1);
	await sync();
	expect(await sealed()).toContain(kept[0]);
	await host.secrets.unset("ledger", SEALED_JOB_INPUT_STAGE, kept[0] ?? "");
});
