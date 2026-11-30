import {
	adoptExternalResource,
	CONSOLE_QUEUES,
	type DeploymentReceipt,
	insertProject,
	type ManagedInstance,
	SEALED_JOB_INPUT_STAGE,
	writeConnection,
} from "telos/platform";
import { putStoredReceipt, readResourceAccess } from "telos/platform/fixtures";
import { useTestApp } from "telos/testing";
import { beforeAll, expect, it } from "vitest";
import { FakeExecutor } from "~registry/ports/executor/executor.fake.ts";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import { FakeProbe } from "~registry/ports/probe/probe.fake.ts";
import { call, SESSION_KEY } from "~registry/testing/support.ts";
import { enqueueResourceJob, listResourceJobs } from "./jobs.ts";

const host = memoryHost();
const runner = new FakeExecutor();
const probes = new FakeProbe();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { Host: host, Executor: runner, Probe: probes },
});

const base = "/projects/tools/environments/dev/instances";
const sync = () => call(app, "POST", "/workspace/sync", {});

type Listing = {
	resources: {
		name: string;
		status: string;
		provider: string;
		region: string;
		connection: string;
		boundAs: string[];
		inUse: boolean;
		job: { action: string; status: string; error?: string } | null;
	}[];
	bindings: { declared: string; resource: string; state: string }[];
	base: string | null;
};

const instance = (
	environment: string,
	name: string,
	extra: Readonly<Record<string, unknown>> = {},
): ManagedInstance =>
	({
		kind: "database",
		name,
		owner: { kind: "environment", name: environment },
		provider: { neon: { region: "aws-us-east-2", connection: "neon" } },
		status: "ready",
		generation: "g1",
		createdAt: "2026-11-17T00:00:00.000Z",
		updatedAt: "2026-11-17T00:00:00.000Z",
		source: "telos",
		...extra,
	}) as ManagedInstance;

beforeAll(async () => {
	// A project with no repository: resources need none.
	await insertProject(host, {
		name: "tools",
		createdAt: "2026-11-17T00:00:00.000Z",
	});
	await writeConnection(host, {
		id: "neon",
		provider: "neon",
		status: "connected",
		createdAt: "2026-11-17T00:00:00.000Z",
		credential: { type: "api-key", value: "key" },
	});
});

it("queues a create, runs it from Telos's own source, and shows it before any record exists", async () => {
	const created = await call<{ job: { status: string } }>(app, "POST", base, {
		kind: "database",
		name: "Main",
		provider: "neon",
		region: "aws-us-east-2",
		connection: "neon",
	});
	expect(created.status).toBe(200);
	expect(created.body.job.status).toBe("queued");
	const pending = await call<Listing>(app, "GET", base);
	expect(pending.body.resources).toMatchObject([
		{
			name: "Main",
			status: "pending",
			provider: "neon",
			region: "aws-us-east-2",
			connection: "neon",
			job: { action: "create", status: "queued" },
		},
	]);
	// A second request for the same resource does not queue twice.
	expect(
		(
			await call(app, "POST", base, {
				kind: "database",
				name: "Main",
				provider: "neon",
				region: "aws-us-east-2",
				connection: "neon",
			})
		).status,
	).toBe(409);
	await sync();
	expect(runner.starts).toHaveLength(1);
	expect(runner.starts[0]).toMatchObject({
		project: "tools",
		sourceUrl: "s3://test/tools/telos.tgz",
		directory: "cloud/console",
		command:
			"resource create database Main --env dev --project tools --on neon --region aws-us-east-2 --connection neon",
	});
	expect(runner.starts[0]?.snapshot).toBeUndefined();
	// The owner as the console resolved it goes with the command: the worker never resolves the stage again.
	expect(runner.starts[0]?.resourceJob).toEqual({
		job: expect.any(String),
		project: "tools",
		action: "create",
		kind: "database",
		name: "Main",
		owner: { kind: "environment", name: "dev" },
	});
	// Neon is quick, so the job runs where builds start in seconds.
	expect(runner.starts[0]?.light).toBe(true);
	// The build provisions and writes the record; the worker then settles the job.
	await host.records.putResource("tools", instance("dev", "Main"));
	runner.finish("build-1", { status: "succeeded" });
	await sync();
	const ready = await call<Listing>(app, "GET", base);
	expect(ready.body.resources).toMatchObject([
		{ name: "Main", status: "ready", job: { status: "succeeded" } },
	]);
});

it("keeps a failed create visible and retries it with the provider on record", async () => {
	await call(app, "POST", base, {
		kind: "database",
		name: "Flaky",
		provider: "neon",
		region: "aws-us-east-2",
		connection: "neon",
	});
	await sync();
	await host.records.putResource(
		"tools",
		instance("dev", "Flaky", {
			status: "failed",
			during: "provision",
			error: "quota exceeded",
		}),
	);
	runner.finish("build-2", { status: "failed", error: "quota exceeded" });
	await sync();
	const failed = await call<Listing>(app, "GET", base);
	expect(
		failed.body.resources.find((view) => view.name === "Flaky"),
	).toMatchObject({
		status: "failed",
		job: { status: "failed", error: "quota exceeded" },
	});
	// A retry may not move the resource: whatever provider the request names, the record wins.
	expect(
		(
			await call(app, "POST", base, {
				kind: "database",
				name: "Flaky",
				provider: "aws",
				region: "us-east-1",
			})
		).status,
	).toBe(200);
	await sync();
	expect(runner.starts.at(-1)?.command).toBe(
		"resource create database Flaky --env dev --project tools --on neon --region aws-us-east-2 --connection neon",
	);
});

it("checks the kind, name, provider, region, and connection before queueing", async () => {
	const attempt = (body: Record<string, unknown>) =>
		call<{ error: { code: string; message: string } }>(app, "POST", base, {
			kind: "database",
			name: "Other",
			provider: "neon",
			region: "aws-us-east-2",
			connection: "neon",
			...body,
		});
	for (const [body, message] of [
		[{ kind: "runtime" }, /not a resource kind/u],
		[{ name: "other-db" }, /must start with a letter/u],
		[{ provider: "cloudflare" }, /can run a database/u],
		[{ provider: "local" }, /can run a database/u],
		[{ provider: "external" }, /Enter a connection URL/u],
		[
			{ provider: "external", url: "mysql://h/db" },
			/must start with postgres/u,
		],
		[{ region: "us east; rm -rf" }, /Choose a region/u],
		[{ connection: undefined }, /Choose a connection of this workspace/u],
		[{ connection: "work" }, /Add workspace connection neon:work/u],
	] as const) {
		const response = await attempt(body);
		expect(response.status).toBe(422);
		expect(response.body.error.message).toMatch(message);
	}
	expect(
		(
			await call(app, "POST", "/projects/nowhere/environments/dev/instances", {
				kind: "database",
				name: "Other",
				provider: "neon",
				region: "aws-us-east-2",
				connection: "neon",
			})
		).status,
	).toBe(404);
	// AWS with no connection is the workspace's own account.
	expect(
		(await attempt({ provider: "aws", connection: undefined })).status,
	).toBe(200); // An RDS instance can outlast the light environment, so its job does not run there.
	await sync();
	expect(
		runner.starts.find((start) => start.command.includes("--on aws"))?.light,
	).toBe(false);
});

it("deletes only on a typed name, and not while the application or a fork depends on it", async () => {
	const remove = (name: string, confirm: string) =>
		call<{ error: { message: string } }>(
			app,
			"POST",
			`${base}/database/${name}/delete`,
			{ confirm },
		);
	expect((await remove("Main", "main")).status).toBe(422);
	expect((await remove("Missing", "Missing")).status).toBe(404);

	const receipt: DeploymentReceipt = {
		version: 1,
		application: "tools",
		stage: "dev",
		target: { kind: "environment", name: "dev" },
		provider: "neon+aws",
		deployedAt: "2026-11-17T00:00:00.000Z",
		catalogFingerprint: "fp",
		runtimes: [],
		databases: [
			{
				name: "Orders",
				resource: "Main",
				instance: {
					kind: "database",
					name: "Main",
					owner: { kind: "environment", name: "dev" },
				},
				generation: "g1",
			},
		],
		webApps: [],
	};
	await putStoredReceipt(host.records, "tools", receipt);
	const used = await remove("Main", "Main");
	expect(used.status).toBe(409);
	expect(used.body.error.message).toMatch(
		/Main is used by the deployed application in dev \(as Orders\)/u,
	);
	const listed = await call<Listing>(app, "GET", base);
	expect(
		listed.body.resources.find((view) => view.name === "Main"),
	).toMatchObject({ inUse: true });
	await host.records.deleteReceipt("tools", "dev");

	await host.records.putResource(
		"tools",
		instance("pr-7", "Main", {
			owner: { kind: "preview", name: "pr-7", environment: "dev" },
			forkOf: {
				kind: "database",
				name: "Main",
				owner: { kind: "environment", name: "dev" },
			},
		}),
	);
	const forked = await remove("Main", "Main");
	expect(forked.status).toBe(409);
	expect(forked.body.error.message).toMatch(
		/Main in dev is the base of the fork\(s\) in pr-7/u,
	);
	await host.records.deleteResource("tools", "pr-7", "database", "Main");

	// Bound in the settings to a name of another, the next deploy uses it: deleting would leave
	// that name answered by nothing.
	await host.records.putConfig("tools", {
		version: 5,
		environments: {
			dev: {
				provider: { aws: { region: "us-east-2" } },
				bindings: { databases: { Orders: "Main" } },
			},
		},
	});
	const bound = await remove("Main", "Main");
	expect(bound.status).toBe(409);
	expect(bound.body.error.message).toBe(
		"Main answers Orders from the next deploy (bound in dev's settings). Bind that name to another database first.",
	);
	await host.records.putConfig("tools", {
		version: 5,
		environments: { dev: { provider: { aws: { region: "us-east-2" } } } },
	});

	expect((await remove("Main", "Main")).status).toBe(200);
	const [job] = await listResourceJobs();
	expect(job).toMatchObject({
		action: "destroy",
		name: "Main",
		status: "queued",
	});
});

it("runs a project's resource jobs side by side", async () => {
	// Main's delete was queued while Flaky's retry and the AWS create were still running.
	await sync();
	const jobs = await listResourceJobs();
	expect(jobs.filter((job) => job.status === "queued")).toEqual([]);
	expect(
		jobs
			.filter((job) => job.status === "running")
			.map((job) => job.name)
			.sort(),
	).toEqual(["Flaky", "Main", "Other"]);
	expect(runner.starts.at(-1)?.command).toBe(
		"resource destroy database Main --env dev --project tools --yes",
	);
});

it("lists an environment that holds only resources, and copies its resources to a new one", async () => {
	await host.records.putResource("tools", instance("prod", "Ledger"));
	await host.records.putResource("tools", instance("prod", "Audit"));
	const listed = await call<{
		environments: { name: string; configured: boolean; resources: number }[];
	}>(app, "GET", "/projects/tools/environments");
	expect(
		listed.body.environments.find((entry) => entry.name === "prod"),
	).toMatchObject({ configured: false, resources: 2 });
	await host.records.putResource("tools", instance("staging", "Audit"));
	const copied = await call<{ jobs: { action: string }[] }>(
		app,
		"POST",
		"/projects/tools/environments/staging/instances/copy",
		{ from: "prod" },
	);
	expect(copied.status).toBe(200);
	expect(copied.body.jobs).toHaveLength(1);
	const [job] = await listResourceJobs();
	expect(job).toMatchObject({
		owner: { kind: "environment", name: "staging" },
		name: "Ledger",
		action: "create",
		provider: { neon: { region: "aws-us-east-2", connection: "neon" } },
	});
	expect(job).not.toHaveProperty("forkOf");
	expect(
		(
			await call(
				app,
				"POST",
				"/projects/tools/environments/prod/instances/copy",
				{ from: "prod" },
			)
		).status,
	).toBe(422);
});

it("refuses to copy from a preview, which holds only copies, instead of copying nothing", async () => {
	await host.records.putPreview("tools", {
		name: "pr-9",
		environment: "prod",
		origin: "pr",
		number: 9,
		createdAt: "2026-11-17T00:00:00.000Z",
		deployedAt: "2026-11-17T00:00:00.000Z",
		expiresAt: "2026-12-17T00:00:00.000Z",
		resources: [],
	});
	await host.records.putResource(
		"tools",
		instance("pr-9", "Ledger", {
			owner: { kind: "preview", name: "pr-9", environment: "prod" },
			forkOf: {
				kind: "database",
				name: "Ledger",
				owner: { kind: "environment", name: "prod" },
			},
		}),
	);
	const before = (await listResourceJobs()).length;
	const copied = await call<{ error: { message: string } }>(
		app,
		"POST",
		"/projects/tools/environments/qa/instances/copy",
		{ from: "pr-9" },
	);
	expect(copied.status).toBe(422);
	expect(copied.body.error.message).toMatch(/not a preview/u);
	expect(await listResourceJobs()).toHaveLength(before);
	// Its page still reads as the preview's: its base's bindings, nothing to change here.
	const listed = await call<Listing>(
		app,
		"GET",
		"/projects/tools/environments/pr-9/instances",
	);
	expect(listed.body.base).toBe("prod");
	expect(listed.body.resources.map((view) => view.name)).toEqual(["Ledger"]);
	await host.records.deleteResource("tools", "pr-9", "database", "Ledger");
	await host.records.deletePreview("tools", "pr-9");
});

it("records an external database as a job of the worker's, seals its URL, and forgets it without touching it", async () => {
	const path = "/projects/tools/environments/legacy/instances";
	const ref = {
		kind: "database",
		name: "Billing",
		owner: { kind: "environment", name: "legacy" },
	} as const;
	const url = "postgres://app:s3cret@db.internal.test:5432/billing";
	const created = await call<{ job: { action: string; status: string } }>(
		app,
		"POST",
		path,
		{ kind: "database", name: "Billing", provider: "external", url },
	);
	expect(created.status).toBe(200);
	expect(created.body.job).toMatchObject({ action: "adopt", status: "queued" });
	// Queued: shown as pending, its URL sealed apart from the job, which names it only by reference.
	const pending = await call<Listing>(app, "GET", path);
	expect(pending.body.resources).toMatchObject([
		{
			name: "Billing",
			status: "pending",
			provider: "external",
			job: { action: "adopt", status: "queued" },
		},
	]);
	expect(
		await host.secrets.get("telos-console", "deploys", "ResourceJobs"),
	).not.toContain("s3cret");
	expect(await host.secrets.list("tools", SEALED_JOB_INPUT_STAGE)).toHaveLength(
		1,
	);
	await sync();
	const listed = await call<Listing & { resources: { details: object }[] }>(
		app,
		"GET",
		path,
	);
	expect(listed.body.resources).toMatchObject([
		{
			name: "Billing",
			status: "ready",
			provider: "external",
			details: { host: "db.internal.test" },
			job: { action: "adopt", status: "succeeded" },
		},
	]);
	expect(JSON.stringify(listed.body)).not.toContain("s3cret");
	expect(await readResourceAccess(host, "tools", ref)).toEqual({ url });
	// The sealed input went with the job.
	expect(await host.secrets.list("tools", SEALED_JOB_INPUT_STAGE)).toEqual([]);
	// Its connection can be replaced in place, which nothing Telos created allows.
	const moved = "postgres://app:n3w@db2.internal.test:5432/billing";
	probes.databasesDown.set(moved, "connection refused");
	const refused = await call<{ error: { code: string; message: string } }>(
		app,
		"POST",
		path,
		{ kind: "database", name: "Billing", provider: "external", url: moved },
	);
	expect(refused.status).toBe(422);
	expect(refused.body.error.code).toBe("unreachable");
	expect(refused.body.error.message).toContain("connection refused");
	expect(refused.body.error.message).not.toContain("n3w");
	// Refused means unchanged, and nothing queued or sealed.
	expect((await readResourceAccess(host, "tools", ref))?.url).toContain(
		"db.internal.test",
	);
	expect(await host.secrets.list("tools", SEALED_JOB_INPUT_STAGE)).toEqual([]);
	// A database only the application can reach is recorded without the test.
	const replaced = await call<{ job: { action: string } }>(app, "POST", path, {
		kind: "database",
		name: "Billing",
		provider: "external",
		url: moved,
		check: false,
	});
	expect(replaced.status).toBe(200);
	expect(replaced.body.job.action).toBe("replace");
	// Until the worker runs it, the old access stands.
	expect((await readResourceAccess(host, "tools", ref))?.url).toBe(url);
	await sync();
	expect((await readResourceAccess(host, "tools", ref))?.url).toBe(moved);
	// Another environment does not get a copy of someone else's database.
	const copied = await call<{ jobs: unknown[] }>(
		app,
		"POST",
		"/projects/tools/environments/legacy2/instances/copy",
		{ from: "legacy" },
	);
	expect(copied.body.jobs).toEqual([]);
	const removed = await call<{ job: { action: string; status: string } }>(
		app,
		"POST",
		`${path}/database/Billing/delete`,
		{ confirm: "Billing" },
	);
	expect(removed.status).toBe(200);
	expect(removed.body.job).toMatchObject({
		action: "forget",
		status: "queued",
	});
	expect(
		await host.records.getResource("tools", "legacy", "database", "Billing"),
	).toBeDefined();
	await sync();
	expect(
		await host.records.getResource("tools", "legacy", "database", "Billing"),
	).toBeUndefined();
	expect(await readResourceAccess(host, "tools", ref)).toBeUndefined();
	// No build ran for any of it.
	expect(
		runner.starts.filter((start) => start.command.includes("Billing")),
	).toEqual([]);
});

it("keeps preview names and pull request preview names from an environment's resources", async () => {
	for (const environment of ["pr-12"]) {
		const refused = await call<{ error: { code: string; message: string } }>(
			app,
			"POST",
			`/projects/tools/environments/${environment}/instances`,
			{
				kind: "database",
				name: "Main",
				provider: "neon",
				region: "aws-us-east-2",
				connection: "neon",
			},
		);
		expect(refused.status).toBe(422);
		expect(refused.body.error.message).toMatch(
			/reserved for pull request previews/u,
		);
		const copied = await call<{ error: { message: string } }>(
			app,
			"POST",
			`/projects/tools/environments/${environment}/instances/copy`,
			{ from: "dev" },
		);
		expect(copied.status).toBe(422);
	}
});

it("shows what failed, and offers a failed removal only as a removal", async () => {
	const ops = "/projects/tools/environments/ops/instances";
	await host.records.putResource(
		"tools",
		instance("ops", "Gone", {
			status: "failed",
			during: "destroy",
			error: "still has connections",
		}),
	);
	await host.records.putResource(
		"tools",
		instance("ops", "Fresh", {
			status: "failed",
			during: "provision",
			error: "quota",
		}),
	);
	const listed = await call<{
		resources: {
			name: string;
			status: string;
			during?: string;
			error?: string;
			retry: { create: boolean; remove: boolean };
		}[];
	}>(app, "GET", ops);
	expect(listed.body.resources).toMatchObject([
		{
			name: "Fresh",
			status: "failed",
			during: "provision",
			retry: { create: true, remove: false },
		},
		{
			name: "Gone",
			status: "failed",
			during: "destroy",
			error: "still has connections",
			retry: { create: false, remove: true },
		},
	]);
	const retried = await call<{ error: { message: string } }>(app, "POST", ops, {
		kind: "database",
		name: "Gone",
	});
	expect(retried.status).toBe(409);
	expect(retried.body.error.message).toBe(
		"Deleting Gone failed, so it may be partly gone. Delete it again.",
	);
	// A failed provision can be created again.
	expect(
		(await call(app, "POST", ops, { kind: "database", name: "Fresh" })).status,
	).toBe(200);
});

it("says the deployed application still uses an external database's earlier URL after it is replaced, until it is deployed again", async () => {
	const owner = { kind: "environment", name: "ops" } as const;
	const ref = { kind: "database", name: "Ledger", owner } as const;
	const first = await adoptExternalResource(host, "tools", {
		...ref,
		access: { url: "postgres://app:a@old.internal.test:5432/ledger" },
	});
	const deployed = (generation: string): DeploymentReceipt => ({
		version: 1,
		application: "tools",
		stage: "ops",
		target: owner,
		provider: "aws",
		deployedAt: "2026-11-17T00:00:00.000Z",
		catalogFingerprint: "fp",
		runtimes: [],
		databases: [
			{
				name: "Ledger",
				resource: "Ledger",
				instance: ref,
				generation,
			},
		],
		webApps: [],
	});
	await putStoredReceipt(host.records, "tools", deployed(first.generation));
	const path = "/projects/tools/environments/ops/instances";
	const ledger = async () =>
		(
			await call<
				Listing & {
					resources: { details: { host?: string }; deployedAccess: string }[];
				}
			>(app, "GET", path)
		).body.resources.find((view) => view.name === "Ledger");
	const problems = async () =>
		(
			await call<{ environments: { name: string; problems: string[] }[] }>(
				app,
				"GET",
				"/projects/tools/environments",
			)
		).body.environments.find((environment) => environment.name === "ops")
			?.problems;
	expect(await ledger()).toMatchObject({
		inUse: true,
		deployedAccess: "current",
	});
	expect(await problems()).toEqual([]);
	// The URL is replaced (the console's replace job does this): the record shows the new host at once.
	const second = await adoptExternalResource(host, "tools", {
		...ref,
		access: { url: "postgres://app:b@new.internal.test:5432/ledger" },
	});
	expect(await ledger()).toMatchObject({
		inUse: true,
		deployedAccess: "earlier",
		details: { host: "new.internal.test" },
	});
	expect(await problems()).toEqual([
		expect.stringMatching(
			/^The deployed application of ops still uses the earlier access of database Ledger in ops: .*Deploy ops again to apply it; a changed access is not deployed by itself, even where deploys follow pushes\.$/u,
		),
	]);
	// Its next deploy is given the new one.
	await putStoredReceipt(host.records, "tools", deployed(second.generation));
	expect(await ledger()).toMatchObject({ deployedAccess: "current" });
	expect(await problems()).toEqual([]);
	await host.records.deleteReceipt("tools", "ops");
});

it("queues a delete asked for while a database is being created behind its create, runs it once that ends, and can be kept until then", async () => {
	type Job = { id: string; action: string; status: string; didNothing?: true };
	type Row = {
		name: string;
		status: string;
		job: Job | null;
		next: Job | null;
	};
	const row = async (name: string) =>
		(await call<{ resources: Row[] }>(app, "GET", base)).body.resources.find(
			(view) => view.name === name,
		);
	const create = async (name: string) => {
		await call(app, "POST", base, {
			kind: "database",
			name,
			provider: "neon",
			region: "aws-us-east-2",
			connection: "neon",
		});
		await sync();
		return `build-${runner.starts.length}`;
	};
	const remove = (name: string) =>
		call<{ job: Job }>(app, "POST", `${base}/database/${name}/delete`, {
			confirm: name,
		});

	// Its build has begun, so it can no longer be cancelled: the delete waits behind it.
	const typo = await create("Typo");
	const asked = await remove("Typo");
	expect(asked.status).toBe(200);
	expect(asked.body.job).toMatchObject({ action: "destroy", status: "queued" });
	expect(await row("Typo")).toMatchObject({
		status: "pending",
		job: { action: "create", status: "running" },
		// The waiting delete says what it waits for: the create on the same database.
		next: {
			action: "destroy",
			status: "queued",
			waitingFor: {
				kind: "resource",
				name: "Typo",
				action: "create",
				stage: "dev",
			},
		},
	});
	expect((await row("Typo"))?.job).not.toHaveProperty("waitingFor");
	const started = runner.starts.length;
	await sync();
	expect(runner.starts).toHaveLength(started);
	// The create ends; the delete is claimed on the next pass and deletes what it made.
	await host.records.putResource("tools", instance("dev", "Typo"));
	runner.finish(typo, { status: "succeeded" });
	await sync();
	await sync();
	expect(runner.starts.at(-1)?.command).toBe(
		"resource destroy database Typo --env dev --project tools --yes",
	);

	// Kept: the waiting delete is cancelled before it begins, and the database stays as made.
	const keep = await create("Keep");
	const queued = await remove("Keep");
	expect(
		(
			await call(
				app,
				"POST",
				`/projects/tools/resource-jobs/${queued.body.job.id}/fail`,
				{},
			)
		).status,
	).toBe(200);
	await host.records.putResource("tools", instance("dev", "Keep"));
	runner.finish(keep, { status: "succeeded" });
	const before = runner.starts.length;
	await sync();
	await sync();
	expect(runner.starts).toHaveLength(before);
	expect(await row("Keep")).toMatchObject({
		status: "ready",
		job: { action: "destroy", status: "failed", didNothing: true },
		next: null,
	});

	// Its create fails with nothing made: the waiting delete has nothing to delete, and ends so.
	const lost = await create("Lost");
	await remove("Lost");
	runner.finish(lost, { status: "failed", error: "quota exceeded" });
	const after = runner.starts.length;
	await sync();
	await sync();
	expect(runner.starts).toHaveLength(after);
	expect(
		(await listResourceJobs()).find(
			(job) => job.name === "Lost" && job.action === "destroy",
		),
	).toMatchObject({ status: "succeeded" });
	expect(await row("Lost")).toBeUndefined();
});

it("ends a delete whose database has no record as having nothing to delete, when claimed and when found cut short", async () => {
	const owner = { kind: "environment", name: "dev" } as const;
	// Queued as an ordinary delete (the create it was asked beside ended with nothing made before
	// it was queued): claimed, it has nothing to delete, and asks for no build.
	const race = await enqueueResourceJob({
		project: "tools",
		kind: "database",
		name: "Raced",
		owner,
		action: "destroy",
	});
	const before = runner.starts.length;
	await sync();
	expect(runner.starts).toHaveLength(before);
	expect(
		(await listResourceJobs()).find((job) => job.id === race?.id),
	).toMatchObject({ status: "succeeded" });

	// Claimed, and the worker stopped before it did anything: the next pass ends it the same way.
	const crashed = await enqueueResourceJob({
		project: "tools",
		kind: "database",
		name: "Crashed",
		owner,
		action: "destroy",
	});
	const raw = await host.secrets.get(
		CONSOLE_QUEUES.project,
		CONSOLE_QUEUES.stage,
		CONSOLE_QUEUES.resourceJobs,
	);
	await host.secrets.set(
		CONSOLE_QUEUES.project,
		CONSOLE_QUEUES.stage,
		CONSOLE_QUEUES.resourceJobs,
		JSON.stringify(
			(JSON.parse(raw ?? "[]") as Record<string, unknown>[]).map((job) =>
				job.id === crashed?.id
					? { ...job, status: "running", startedAt: new Date().toISOString() }
					: job,
			),
		),
	);
	await sync();
	expect(runner.starts).toHaveLength(before);
	expect(
		(await listResourceJobs()).find((job) => job.id === crashed?.id),
	).toMatchObject({ status: "succeeded" });

	// A delete whose database has a record still asks for its build.
	await host.records.putResource("tools", instance("dev", "Kept2"));
	await enqueueResourceJob({
		project: "tools",
		kind: "database",
		name: "Kept2",
		owner,
		action: "destroy",
	});
	await sync();
	expect(runner.starts.at(-1)?.command).toBe(
		"resource destroy database Kept2 --env dev --project tools --yes",
	);
});
