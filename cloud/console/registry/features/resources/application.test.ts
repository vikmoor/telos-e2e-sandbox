import { CONSOLE_QUEUES, instanceStage, writeConnection } from "telos/platform";
import { putStoredReceipt } from "telos/platform/fixtures";
import { useTestApp } from "telos/testing";
import { beforeEach, expect, it } from "vitest";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import {
	call,
	catalogOf,
	previewOf,
	readyDatabase,
	receiptOf,
	SESSION_KEY,
	savedConfig,
} from "~registry/testing/support.ts";
import { connections } from "../connections/store.ts";
import { enqueueResourceJob, failResourceJobByOperator } from "./jobs.ts";

const host = memoryHost();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { Host: host },
});
const path = "/projects/shop/environments/prod/application";
const servicesPath = "/projects/shop/environments/prod/services";
beforeEach(async () => {
	connections.reset();
	await host.records.putCatalog(
		"shop",
		"fp-1",
		catalogOf({
			webApps: [{ name: "Shop", api: "/api" }],
			databases: [
				{ name: "Shop", migrations: [], fingerprint: "d" },
				{ name: "Reports", migrations: [], fingerprint: "e" },
			],
		}),
	);
	await putStoredReceipt(
		host.records,
		"shop",
		receiptOf({
			stage: "prod",
			webApps: [{ name: "Shop", provider: "aws", url: "https://web.test" }],
		}),
	);
	await host.records.putConfig("shop", {
		version: 5,
		updatedAt: "2026-09-01T11:00:00.000Z",
		environments: {
			prod: {
				provider: { aws: { region: "us-east-2" } },
				services: {
					webApps: {
						Shop: { aws: { region: "us-east-1", environment: { KEEP: "me" } } },
					},
				},
				// Reports is answered by a resource under another name; Shop by the one named Shop.
				bindings: { databases: { Reports: "Analytics" } },
				branch: "main",
				previews: { ttl: "7d", data: "fork" },
			},
			staging: {
				branch: "staging",
				provider: { aws: { region: "eu-west-1" } },
			},
		},
	});
	// The host outlives each test: start from the one instance every test expects.
	for (const instance of await host.records.listResources("shop"))
		await host.records.deleteResource(
			"shop",
			instanceStage(instance),
			instance.kind,
			instance.name,
		);
	await readyDatabase(host, "shop", "prod", "Shop", {
		provider: { neon: { region: "aws-us-east-1", connection: "neon:work" } },
	});
});
type Resource = Record<string, unknown> & { name: string; kind: string };
type Application = {
	revision: string;
	services: Resource[];
	databases: Resource[];
	configEnvironment: string;
	preview: boolean;
	deployedCatalogFingerprint: string | null;
};
/** The application view, with its databases and services as one list for assertions. */
async function read(url: string) {
	const { body } = await call<Application>(app, "GET", url);
	return {
		...body,
		resources: [...(body.databases ?? []), ...(body.services ?? [])],
	};
}
const inventory = () => read(path);

it("lists declared resources, by kind, with what was deployed and where each will run next", async () => {
	expect(
		(
			await call<{ declared: unknown }>(
				app,
				"GET",
				"/projects/nothing/declared",
			)
		).body.declared,
	).toBeNull();
	const declared = await call<{ declared: Record<string, unknown> }>(
		app,
		"GET",
		"/projects/shop/declared?environment=prod",
	);
	expect(declared.body.declared).toEqual({
		runtimes: ["application"],
		databases: ["Shop", "Reports"],
		webApps: ["Shop"],
		fingerprint: "fp-1",
		recordedAt: "2026-09-01T10:00:00.000Z",
	});
	const data = await inventory();
	expect(data.deployedCatalogFingerprint).toBe("fp-1");
	// The same name in two kinds is two resources: the web app is placed, the database is bound.
	expect(data.resources.map((r) => [r.kind, r.name])).toEqual([
		["database", "Shop"],
		["database", "Reports"],
		["runtime", "application"],
		["webApp", "Shop"],
	]);
	// A database is never placed: it shows the resource bound to it and where that resource's instance lives.
	expect(
		data.resources.find((r) => r.kind === "database" && r.name === "Reports"),
	).toMatchObject({
		deployed: null,
		target: null,
		editable: false,
		binding: { resource: "Analytics", explicit: true, status: "missing" },
	});
	expect(
		data.resources.find((r) => r.kind === "database" && r.name === "Shop"),
	).toMatchObject({
		deployed: { provider: "neon" },
		target: {
			provider: "neon",
			region: "aws-us-east-1",
			connection: "neon:work",
			source: "own",
		},
		editable: false,
		binding: { resource: "Shop", explicit: false, status: "ready" },
	});
	expect(
		data.resources.find((r) => r.kind === "webApp" && r.name === "Shop"),
	).toMatchObject({
		deployed: { provider: "aws", url: "https://web.test" },
		target: { provider: "aws", region: "us-east-1", source: "own" },
		editable: true,
		binding: null,
	});
	expect(data.resources.find((r) => r.kind === "runtime")).toMatchObject({
		target: { provider: "aws", source: "environment" },
		editable: true,
		binding: null,
	});
	await readyDatabase(host, "shop", "prod", "Analytics", {
		status: "failed",
		during: "provision",
		provider: { aws: { region: "us-east-2" } },
		error: "quota",
	});
	expect(
		(await inventory()).resources.find(
			(r) => r.kind === "database" && r.name === "Reports",
		),
	).toMatchObject({
		target: { provider: "aws", region: "us-east-2", source: "own" },
		editable: false,
		binding: { resource: "Analytics", explicit: true, status: "failed" },
	});
});

it("places one web app, preserves unrelated configuration, rejects stale edits, and refuses to place a database", async () => {
	const { revision } = await inventory();
	const body = {
		provider: "aws",
		region: "eu-central-1",
		connection: "",
		revision,
	};
	const refused = await call<{ error: { code: string; message: string } }>(
		app,
		"PUT",
		`${servicesPath}/databases/Shop`,
		{ ...body, provider: "neon", region: "aws-eu-central-1" },
	);
	expect(refused.status).toBe(422);
	expect(refused.body.error).toMatchObject({
		code: "invalidResource",
		message: expect.stringContaining("Add a database to the environment"),
	});
	expect((await inventory()).revision).toBe(revision);
	const saved = await call(app, "PUT", `${servicesPath}/webApps/Shop`, body);
	expect(saved.status).toBe(200);
	const config = await savedConfig(host, "shop");
	expect(config?.environments.prod).toMatchObject({
		branch: "main",
		previews: { ttl: "7d", data: "fork" },
		bindings: { databases: { Reports: "Analytics" } },
		services: {
			webApps: {
				Shop: { aws: { region: "eu-central-1", environment: { KEEP: "me" } } },
			},
		},
	});
	expect(config?.environments.prod?.services).not.toHaveProperty("databases");
	expect(config?.environments.staging?.provider).toEqual({
		aws: { region: "eu-west-1" },
	});
	expect(
		(await call(app, "PUT", `${servicesPath}/runtimes/application`, body))
			.status,
	).toBe(409);
	const fresh = await inventory();
	expect(
		(
			await call(app, "PUT", `${servicesPath}/webApps/Shop`, {
				...body,
				provider: "inherit",
				revision: fresh.revision,
			})
		).status,
	).toBe(200);
	expect(
		(await savedConfig(host, "shop"))?.environments.prod,
	).not.toHaveProperty("services");
});

it("edits runtime sizing, preserves other AWS options, and restores defaults explicitly", async () => {
	const original = await savedConfig(host, "shop");
	if (!original?.environments.prod) throw new Error("Missing fixture");
	await host.records.putConfig("shop", {
		...original,
		environments: {
			...original.environments,
			prod: {
				...original.environments.prod,
				provider: {
					aws: {
						region: "us-east-2",
						memoryMb: 1024,
						timeoutSeconds: 60,
						environment: { MODE: "test" },
						schedule: {
							expression: "rate(1 minute)",
							path: "/tick",
							secret: "key",
						},
					},
				},
			},
		},
	});
	const body = {
		provider: "aws",
		connection: "",
		region: "us-east-2",
		memoryMb: 2048,
		timeoutSeconds: 120,
		revision: (await inventory()).revision,
	};
	expect(
		(await call(app, "PUT", `${servicesPath}/runtimes/application`, body))
			.status,
	).toBe(200);
	const saved = await savedConfig(host, "shop");
	if (!saved) throw new Error("Missing saved configuration");
	expect(saved.environments.prod?.services?.runtimes?.application).toEqual({
		aws: {
			region: "us-east-2",
			environment: { MODE: "test" },
			schedule: { expression: "rate(1 minute)", path: "/tick", secret: "key" },
		},
	});
	expect(saved.environments.prod?.services?.webApps).toEqual(
		original.environments.prod?.services?.webApps,
	);
	expect(saved.environments.prod?.bindings).toEqual(
		original.environments.prod?.bindings,
	);
	expect(saved.environments.staging).toEqual(original.environments.staging);
	expect(saved.environments.prod?.runtimeSettings?.application).toEqual({
		memoryMb: 2048,
		timeoutSeconds: 120,
	});
	expect(
		(await call(app, "PUT", `${servicesPath}/runtimes/application`, body))
			.status,
	).toBe(409);
	expect(
		(await inventory()).resources.find((r) => r.kind === "runtime"),
	).toMatchObject({ target: { memoryMb: 2048, timeoutSeconds: 120 } });
	expect(
		(
			await call(app, "PUT", `${servicesPath}/runtimes/application`, {
				...body,
				revision: (await inventory()).revision,
				memoryMb: null,
				timeoutSeconds: null,
			})
		).status,
	).toBe(200);
	const reset = (await savedConfig(host, "shop"))?.environments.prod?.services
		?.runtimes?.application?.aws;
	expect(reset).not.toHaveProperty("memoryMb");
	expect(reset).not.toHaveProperty("timeoutSeconds");
	expect(reset).toHaveProperty("environment.MODE", "test");
});

it("rejects invalid runtime sizes and sizing on other resource kinds", async () => {
	const body = {
		provider: "aws",
		connection: "",
		region: "us-east-2",
		revision: (await inventory()).revision,
	};
	for (const options of [
		{ memoryMb: 127 },
		{ memoryMb: 10241 },
		{ memoryMb: 512.5 },
		{ timeoutSeconds: 0 },
		{ timeoutSeconds: 901 },
		{ timeoutSeconds: 1.5 },
	]) {
		expect(
			(
				await call(app, "PUT", `${servicesPath}/runtimes/application`, {
					...body,
					...options,
				})
			).status,
		).toBe(422);
	}
	expect(
		(
			await call(app, "PUT", `${servicesPath}/webApps/Shop`, {
				...body,
				memoryMb: 512,
			})
		).status,
	).toBe(422);
	expect(
		(await savedConfig(host, "shop"))?.environments.prod?.services,
	).not.toHaveProperty("runtimes");
});

it("changes runtime sizing while continuing to inherit provider placement", async () => {
	const body = {
		provider: "inherit",
		connection: "",
		region: "",
		memoryMb: 1536,
		timeoutSeconds: 90,
		revision: (await inventory()).revision,
	};
	expect(
		(await call(app, "PUT", `${servicesPath}/runtimes/application`, body))
			.status,
	).toBe(200);
	const config = await savedConfig(host, "shop");
	expect(config?.environments.prod?.runtimeSettings?.application).toEqual({
		memoryMb: 1536,
		timeoutSeconds: 90,
	});
	expect(config?.environments.prod?.services?.runtimes).toBeUndefined();
	expect(
		(await inventory()).resources.find((r) => r.kind === "runtime"),
	).toMatchObject({
		target: { source: "environment", memoryMb: 1536, timeoutSeconds: 90 },
	});
});

it("rejects nonexistent resources, unsupported providers, and missing connections, and accepts a connected one", async () => {
	const { revision } = await inventory();
	const body = {
		provider: "aws",
		region: "us-west-2",
		connection: "",
		revision,
	};
	expect(
		(await call(app, "PUT", `${servicesPath}/webApps/Ghost`, body)).status,
	).toBe(422);
	expect(
		(await call(app, "PUT", `${servicesPath}/ports/Shop`, body)).status,
	).toBe(422);
	// Neon holds databases, and databases are not placed: it can run nothing that is.
	expect(
		(
			await call(app, "PUT", `${servicesPath}/runtimes/application`, {
				...body,
				provider: "neon",
			})
		).status,
	).toBe(422);
	expect(
		(
			await call(app, "PUT", `${servicesPath}/webApps/Shop`, {
				...body,
				connection: "aws:missing",
			})
		).status,
	).toBe(422);
	await writeConnection(host, {
		id: "aws:edge",
		provider: "aws",
		name: "edge",
		status: "verified",
		createdAt: "t",
		verifiedAt: "2026-01-01T00:00:00.000Z",
		credential: {
			type: "assume-role",
			region: "us-west-2",
			roleName: "telos-link-edge",
			externalId: "ext",
			accountId: "222222222222",
			roleArn: "arn:aws:iam::222222222222:role/telos-link-edge",
		},
	});
	connections.reset();
	const placed = await call(
		app,
		"PUT",
		`${servicesPath}/runtimes/application`,
		{
			...body,
			connection: "aws:edge",
		},
	);
	expect(placed.status).toBe(200);
	expect(
		(await savedConfig(host, "shop"))?.environments.prod?.services?.runtimes
			?.application,
	).toEqual({ aws: { region: "us-west-2", connection: "aws:edge" } });
});

it("reads a preview's placement and bindings from its base environment without allowing edits", async () => {
	await putStoredReceipt(host.records, "shop", receiptOf({ stage: "pr-3" }));
	await host.records.putPreview(
		"shop",
		previewOf({ name: "pr-3", environment: "prod" }),
	);
	const preview = () => read("/projects/shop/environments/pr-3/application");
	const data = await preview();
	expect(data).toMatchObject({ configEnvironment: "prod", preview: true });
	expect(data.resources.every((r) => r.editable === false)).toBe(true);
	// Before the preview has its own copy, it shows its base's instance.
	expect(
		data.resources.find((r) => r.kind === "database" && r.name === "Shop"),
	).toMatchObject({
		target: { provider: "neon", region: "aws-us-east-1" },
		binding: { resource: "Shop", explicit: false, status: "ready" },
	});
	await readyDatabase(host, "shop", "pr-3", "Shop", {
		owner: { kind: "preview", name: "pr-3", environment: "prod" },
		status: "provisioning",
		claim: { id: "job-1", at: "2026-09-01T09:00:00.000Z", by: "job" },
		forkOf: {
			kind: "database",
			name: "Shop",
			owner: { kind: "environment", name: "prod" },
		},
		provider: { neon: { region: "aws-eu-west-2" } },
	});
	expect(
		(await preview()).resources.find(
			(r) => r.kind === "database" && r.name === "Shop",
		),
	).toMatchObject({
		target: { provider: "neon", region: "aws-eu-west-2" },
		binding: { resource: "Shop", explicit: false, status: "provisioning" },
	});
	const { revision } = await inventory();
	expect(
		(
			await call(
				app,
				"PUT",
				"/projects/shop/environments/pr-3/services/runtimes/application",
				{ provider: "aws", region: "us-east-2", connection: "", revision },
			)
		).status,
	).toBe(422);
	const bound = await call<{ error: { code: string } }>(
		app,
		"PUT",
		"/projects/shop/environments/pr-3/bindings",
		{ databases: {}, revision },
	);
	expect(bound.status).toBe(422);
	expect(bound.body.error.code).toBe("invalidResource");
	expect((await inventory()).revision).toBe(revision);
});

it("binds declared databases to resources that exist, omitting the default, and rejects stale or invalid edits", async () => {
	const bindings = "/projects/shop/environments/prod/bindings";
	const put = (databases: Record<string, string>, revision: string) =>
		call<{
			saved: boolean;
			revision: string;
			bindings: { databases: Record<string, string> };
			error: { code: string; message: string };
		}>(app, "PUT", bindings, { databases, revision });
	const { revision } = await inventory();
	// The resource must exist in this environment, in any state.
	const absent = await put({ Reports: "Warehouse" }, revision);
	expect(absent.status).toBe(422);
	expect(absent.body.error).toMatchObject({
		code: "invalidResource",
		message: expect.stringContaining("no database resource Warehouse in prod"),
	});
	await readyDatabase(host, "shop", "staging", "Warehouse");
	expect((await put({ Reports: "Warehouse" }, revision)).status).toBe(422);
	const malformed = await put({ Reports: "not a name" }, revision);
	expect(malformed.status).toBe(422);
	expect(malformed.body.error.code).toBe("invalidConfig");
	const undeclared = await put({ Ghost: "Shop" }, revision);
	expect(undeclared.status).toBe(422);
	expect(undeclared.body.error).toMatchObject({
		code: "invalidConfig",
		message: expect.stringContaining(
			'the application declares no database named "Ghost"',
		),
	});
	expect((await inventory()).revision).toBe(revision);
	await readyDatabase(host, "shop", "prod", "Warehouse", {
		status: "provisioning",
		claim: { id: "job-1", at: "2026-09-01T09:00:00.000Z", by: "job" },
	});
	const saved = await put({ Reports: "Warehouse", Shop: "Shop" }, revision);
	expect(saved.status).toBe(200);
	expect(saved.body).toMatchObject({
		saved: true,
		bindings: { databases: { Reports: "Warehouse" } },
	});
	const config = await savedConfig(host, "shop");
	// The body replaces the bindings; a name bound to itself is the default and is not written.
	expect(config?.environments.prod?.bindings).toEqual({
		databases: { Reports: "Warehouse" },
	});
	expect(config?.environments.prod).toMatchObject({
		branch: "main",
		previews: { ttl: "7d", data: "fork" },
		services: { webApps: { Shop: { aws: { region: "us-east-1" } } } },
	});
	expect(config?.environments.staging).toEqual({
		branch: "staging",
		provider: { aws: { region: "eu-west-1" } },
	});
	const after = await inventory();
	expect(after.revision).toBe(saved.body.revision);
	expect(
		after.resources.find((r) => r.kind === "database" && r.name === "Reports"),
	).toMatchObject({
		binding: { resource: "Warehouse", explicit: true, status: "provisioning" },
	});
	const stale = await put({}, revision);
	expect(stale.status).toBe(409);
	expect(stale.body.error.code).toBe("conflict");
	expect((await put({}, after.revision)).status).toBe(200);
	expect(
		(await savedConfig(host, "shop"))?.environments.prod,
	).not.toHaveProperty("bindings");
	expect(
		(
			await call(app, "PUT", "/projects/shop/environments/nowhere/bindings", {
				databases: {},
				revision: (await inventory()).revision,
			})
		).status,
	).toBe(404);
});

it("binds to a database still being created, before its job writes a record, and not to one being deleted", async () => {
	const bindings = "/projects/shop/environments/prod/bindings";
	const put = (databases: Record<string, string>, revision: string) =>
		call<{ revision: string; error: { code: string; message: string } }>(
			app,
			"PUT",
			bindings,
			{ databases, revision },
		);
	const prod = { kind: "environment", name: "prod" } as const;
	// Queued: no record yet, but the job will make it, and readiness holds the deploy until it is ready.
	const job = await enqueueResourceJob({
		project: "shop",
		kind: "database",
		name: "Orders",
		owner: prod,
		action: "create",
		provider: { neon: { region: "aws-us-east-1", connection: "neon" } },
	});
	const saved = await put({ Reports: "Orders" }, (await inventory()).revision);
	expect(saved.status).toBe(200);
	expect(
		(await savedConfig(host, "shop"))?.environments.prod?.bindings,
	).toEqual({ databases: { Reports: "Orders" } });
	// Once the job has ended (here, failed) with nothing made, nothing will: it is refused again.
	await failResourceJobByOperator("shop", job?.id ?? "");
	const ended = await put({ Reports: "Orders" }, saved.body.revision);
	expect(ended.status).toBe(200);
	const fresh = await put({}, ended.body.revision);
	const refused = await put({ Reports: "Orders" }, fresh.body.revision);
	expect(refused.status).toBe(422);
	expect(refused.body.error.message).toBe(
		"Reports: there is no database resource Orders in prod. Add it first.",
	);
	// Being deleted: refused, whether its record says so yet or only its queued job does.
	await readyDatabase(host, "shop", "prod", "Old");
	await enqueueResourceJob({
		project: "shop",
		kind: "database",
		name: "Old",
		owner: prod,
		action: "destroy",
	});
	const deleting = await put({ Reports: "Old" }, fresh.body.revision);
	expect(deleting.status).toBe(422);
	expect(deleting.body.error.message).toBe(
		"Reports: Old is being deleted. Choose another database.",
	);
	// Its delete failed: half deleted, it takes no new name.
	await readyDatabase(host, "shop", "prod", "Gone", {
		status: "failed",
		during: "destroy",
		error: "boom",
	});
	const halfDeleted = await put({ Reports: "Gone" }, fresh.body.revision);
	expect(halfDeleted.status).toBe(422);
	expect(halfDeleted.body.error.message).toBe(
		"Reports: deleting Gone failed. Delete it again, or choose another database.",
	);
	// A delete cancelled before it asked for a build did nothing: the database is as it was.
	await readyDatabase(host, "shop", "prod", "Kept");
	const destroy = await enqueueResourceJob({
		project: "shop",
		kind: "database",
		name: "Kept",
		owner: prod,
		action: "destroy",
	});
	await failResourceJobByOperator("shop", destroy?.id ?? "");
	const kept = await put({ Reports: "Kept" }, fresh.body.revision);
	expect(kept.status).toBe(200);
	// A delete whose build failed before it changed anything (refused because the deployed
	// application uses the database): its record is as it was, and it takes a name as before.
	await readyDatabase(host, "shop", "prod", "Used");
	const refusedDelete = await enqueueResourceJob({
		project: "shop",
		kind: "database",
		name: "Used",
		owner: prod,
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
			(JSON.parse(raw ?? "[]") as Record<string, unknown>[]).map((stored) =>
				stored.id === refusedDelete?.id
					? {
							...stored,
							status: "failed",
							startedAt: "2026-11-20T00:00:00.000Z",
							buildId: "build-used",
							finishedAt: "2026-11-20T00:01:00.000Z",
							error:
								"Database Used is used by the deployed application of prod.",
						}
					: stored,
			),
		),
	);
	const used = await put({ Reports: "Used" }, kept.body.revision);
	expect(used.status).toBe(200);
});

it("refuses bindings that answer two declared databases with one resource", async () => {
	const { revision } = await inventory();
	const shared = await call<{ error: { code: string; message: string } }>(
		app,
		"PUT",
		"/projects/shop/environments/prod/bindings",
		{ databases: { Reports: "Shop" }, revision },
	);
	expect(shared.status).toBe(422);
	expect(shared.body.error).toMatchObject({
		code: "invalidConfig",
		message:
			'Environment "prod": the database Shop would answer Shop and Reports. A database answers one declared name: bind all but one of them to another database.',
	});
	expect((await inventory()).revision).toBe(revision);
});

it("does not claim a connection when only code-managed deployment facts are known, and keeps custom credentials", async () => {
	await putStoredReceipt(host.records, "legacy", {
		...receiptOf(),
		application: "legacy",
	});
	const result = await read("/projects/legacy/environments/dev/application");
	expect(result.resources.find((r) => r.name === "application")).toMatchObject({
		deployed: { provider: "aws" },
		target: null,
		editable: false,
	});
	await host.records.putConfig("shop", {
		version: 5,
		environments: {
			prod: { provider: { aws: { region: "us-east-2", profile: "special" } } },
		},
	});
	const { revision } = await inventory();
	const refused = await call(
		app,
		"PUT",
		`${servicesPath}/runtimes/application`,
		{
			provider: "aws",
			region: "us-west-2",
			connection: "",
			revision,
		},
	);
	expect(refused.status).toBe(422);
	expect(
		(await savedConfig(host, "shop"))?.environments.prod?.provider,
	).toEqual({
		aws: { region: "us-east-2", profile: "special" },
	});
});
