import {
	insertProject,
	type ResourceRecord,
	removeProject,
} from "telos/platform";
import { putStoredReceipt } from "telos/platform/fixtures";
import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { FakeExecutor } from "~registry/ports/executor/executor.fake.ts";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import {
	call,
	previewOf,
	readyDatabase,
	receiptOf,
	SESSION_KEY,
} from "~registry/testing/support.ts";
import { projectTargets } from "../environments/target.ts";
import type { ResourceJob } from "../resources/jobs.ts";
import {
	environmentRemovalProblems,
	environmentsOf,
	type ProjectInventory,
	projectInventory,
	projectRemovalProblems,
} from "./ownership.ts";

const host = memoryHost();
const runner = new FakeExecutor();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { Host: host, Executor: runner },
});

const prod = { kind: "environment", name: "prod" } as const;
const analytics = { kind: "database", name: "Analytics", owner: prod } as const;
const at = "2026-11-17T00:00:00.000Z";

type Listed = { name: string; createdAt: string; deployed: boolean };

it("refuses to delete an instance a preview shares, though its own environment's deploy no longer uses it", async () => {
	await insertProject(host, { name: "data", createdAt: at });
	await readyDatabase(host, "data", "prod", "Analytics");
	const remove = () =>
		call<{ error: { message: string } }>(
			app,
			"POST",
			"/projects/data/environments/prod/instances/database/Analytics/delete",
			{ confirm: "Analytics" },
		);
	// pr-7 shares prod/Analytics, and has deployed; prod has since deployed without it.
	await host.records.putPreview(
		"data",
		previewOf({
			name: "pr-7",
			environment: "prod",
			resources: [
				{
					kind: "database",
					name: "Analytics",
					use: "share",
					instance: analytics,
				},
			],
		}),
	);
	await putStoredReceipt(
		host.records,
		"data",
		receiptOf({
			application: "data",
			stage: "pr-7",
			target: { kind: "preview", name: "pr-7", environment: "prod" },
			databases: [
				{
					name: "Analytics",
					resource: "Analytics",
					instance: analytics,
					generation: "g1",
				},
			],
		}),
	);
	await putStoredReceipt(
		host.records,
		"data",
		receiptOf({ application: "data", stage: "prod", databases: [] }),
	);
	const refused = await remove();
	expect(refused.status).toBe(409);
	expect(refused.body.error.message).toMatch(
		/Analytics in prod is shared with preview pr-7 of prod \(as Analytics\), whose deployed application uses it/u,
	);
	expect(
		await host.records.getResource("data", "prod", "database", "Analytics"),
	).toBeDefined();

	// The preview's page shows the binding as shared, not missing.
	const listing = await call<{
		bindings: { declared: string; state: string; sharedFrom: string | null }[];
	}>(app, "GET", "/projects/data/environments/pr-7/instances");
	expect(listing.body.bindings).toEqual([
		expect.objectContaining({
			declared: "Analytics",
			state: "shared",
			sharedFrom: "prod",
		}),
	]);

	// Once the preview is gone, the instance can go; a second request while its job is queued cannot.
	await host.records.deleteReceipt("data", "pr-7");
	await host.records.deletePreview("data", "pr-7");
	expect((await remove()).status).toBe(200);
	const again = await remove();
	expect(again.status).toBe(409);
	expect(again.body.error.message).toMatch(/already being worked on/u);
});

it("does not forget a project that owns resources it never deployed, and finds one whose record was lost", async () => {
	await insertProject(host, { name: "tools", createdAt: at });
	await readyDatabase(host, "tools", "main", "Ledger");
	const removal = await call<{ error: { code: string; details: string[] } }>(
		app,
		"DELETE",
		"/projects/tools",
	);
	expect(removal.status).toBe(409);
	expect(removal.body.error.code).toBe("deployed");
	expect(removal.body.error.details).toContain("main holds database Ledger.");
	// An earlier console dropped such a project from the index; it is found again by what it owns.
	await removeProject(host, "tools");
	const listed = await call<{ projects: Listed[] }>(app, "GET", "/projects");
	expect(listed.body.projects).toContainEqual({
		name: "tools",
		recovered: true,
		deployed: false,
	});
	expect((await call(app, "GET", "/projects/tools/environments")).status).toBe(
		200,
	);
	// Once it owns nothing, it can be removed and is gone.
	await host.records.deleteResource("tools", "main", "database", "Ledger");
	expect((await call(app, "DELETE", "/projects/tools")).status).toBe(204);
	expect(
		(await call<{ projects: Listed[] }>(app, "GET", "/projects")).body.projects
			.map((project) => project.name)
			.includes("tools"),
	).toBe(false);
});

it("does not forget a project while resource work for it is in flight, or while it configures an environment", async () => {
	await insertProject(host, { name: "queued", createdAt: at });
	const { writeConnection } = await import("telos/platform");
	await writeConnection(host, {
		id: "neon",
		provider: "neon",
		status: "connected",
		createdAt: at,
		credential: { type: "api-key", value: "key" },
	});
	expect(
		(
			await call(app, "POST", "/projects/queued/environments/main/instances", {
				kind: "database",
				name: "Ledger",
				provider: "neon",
				region: "aws-us-east-2",
				connection: "neon",
			})
		).status,
	).toBe(200);
	const removal = await call<{ error: { details: string[] } }>(
		app,
		"DELETE",
		"/projects/queued",
	);
	expect(removal.status).toBe(409);
	expect(removal.body.error.details).toContain(
		"Resource work is in flight for Ledger in main.",
	);
	// Its record lost, the queued work alone keeps it listed.
	await removeProject(host, "queued");
	expect(
		(await call<{ projects: Listed[] }>(app, "GET", "/projects")).body.projects
			.map((project) => project.name)
			.includes("queued"),
	).toBe(true);

	await insertProject(host, { name: "configured", createdAt: at });
	await host.records.putConfig("configured", {
		version: 5,
		environments: {
			dev: { provider: { aws: { region: "us-east-1" } }, branch: "main" },
		},
	});
	const configured = await call<{ error: { details: string[] } }>(
		app,
		"DELETE",
		"/projects/configured",
	);
	expect(configured.status).toBe(409);
	expect(configured.body.error.details).toEqual([
		"Environment(s) dev still exist.",
	]);
});

const inventory = (
	overrides: Partial<ProjectInventory> = {},
): ProjectInventory => ({
	project: "shop",
	config: undefined,
	receipts: [],
	previews: [],
	instances: [],
	footprints: [],
	jobs: [],
	runs: [],
	inspections: [],
	...overrides,
});

const record = (owner: ResourceRecord["owner"], name: string) =>
	({
		kind: "database",
		name,
		owner,
		provider: { neon: {} },
		status: "ready",
		generation: "g1",
		createdAt: at,
		updatedAt: at,
		source: "telos",
	}) as ResourceRecord;

it("defines which environments a project has in one place", () => {
	const found = environmentsOf(
		inventory({
			config: {
				version: 5,
				environments: {
					prod: { provider: { aws: {} }, branch: "main" },
				},
			},
			receipts: [
				{
					...receiptOf({ stage: "legacy" }),
					target: { kind: "environment", name: "legacy" },
					databases: [],
				},
				{
					...receiptOf({ stage: "pr-3" }),
					target: { kind: "preview", name: "pr-3", environment: "prod" },
					databases: [],
				},
			],
			previews: [
				previewOf({ name: "pr-3", environment: "prod" }),
				// A preview of an environment nothing else holds: its base still exists.
				previewOf({ name: "pr-9", environment: "gone" }),
			],
			instances: [
				record({ kind: "environment", name: "data" }, "Warehouse"),
				record({ kind: "preview", name: "pr-3", environment: "prod" }, "Shop"),
			],
			jobs: [
				{
					id: "j",
					project: "shop",
					owner: { kind: "environment", name: "staging" },
					kind: "database",
					name: "Shop",
					action: "create",
					provider: { neon: {} },
					createdAt: at,
					status: "queued",
				} as ResourceJob,
			],
		}),
	);
	expect(
		found.map((environment) => [
			environment.name,
			environment.configured,
			environment.deployed,
			environment.resources,
			environment.jobs,
			environment.previews,
		]),
	).toEqual([
		["prod", true, false, 0, 0, 1],
		["legacy", false, true, 0, 0, 0],
		["data", false, false, 1, 0, 0],
		["staging", false, false, 0, 1, 0],
		["gone", false, false, 0, 0, 1],
	]);
});

it("says what removing an environment's configuration, or a project, requires", () => {
	const job = {
		id: "j",
		project: "shop",
		owner: { kind: "preview", name: "pr-3", environment: "prod" },
		kind: "database",
		name: "Shop",
		action: "destroy",
		createdAt: at,
		status: "running",
		startedAt: at,
	} as ResourceJob;
	const held = inventory({
		receipts: [
			{
				...receiptOf({ stage: "prod" }),
				target: { kind: "environment", name: "prod" },
				databases: [],
			},
		],
		instances: [record({ kind: "environment", name: "prod" }, "Old")],
		previews: [previewOf({ name: "pr-3", environment: "prod" })],
		jobs: [job],
	});
	expect(environmentRemovalProblems(held, "prod")).toEqual([
		"prod has a deployed application.",
		"prod holds database Old.",
		"prod has preview(s) pr-3.",
		"Resource work is in flight for Shop in preview pr-3 of prod.",
	]);
	expect(environmentRemovalProblems(held, "other")).toEqual([]);
	expect(projectRemovalProblems(inventory())).toEqual([]);
	// A preview's instance left without its record still belongs to the project.
	expect(
		projectRemovalProblems(
			inventory({
				instances: [
					record(
						{ kind: "preview", name: "pr-4", environment: "prod" },
						"Shop",
					),
				],
			}),
		),
	).toEqual(["It holds database Shop in pr-4."]);
	expect(
		projectRemovalProblems(
			inventory({
				inspections: [{} as ProjectInventory["inspections"][number]],
			}),
		),
	).toEqual(["Its requirements are being read."]);
});

it("reads a preview's receipt left without its record by a removal cut short as that preview, never an environment", async () => {
	await insertProject(host, { name: "orphan", createdAt: at });
	await putStoredReceipt(
		host.records,
		"orphan",
		receiptOf({ application: "orphan", stage: "prod", databases: [] }),
	);
	// The removal deleted the preview's record and was cut short before its receipt.
	await putStoredReceipt(
		host.records,
		"orphan",
		receiptOf({
			application: "orphan",
			stage: "pr-7",
			target: { kind: "preview", name: "pr-7", environment: "prod" },
			deployedAt: "2026-11-10T00:00:00.000Z",
			databases: [],
		}),
	);
	const known = await projectTargets("orphan");
	expect(known.environments.map((environment) => environment.name)).toEqual([
		"prod",
	]);
	expect(known.target("pr-7")).toEqual({
		kind: "preview",
		name: "pr-7",
		environment: "prod",
	});
	// Listed as a preview of its base, already expired: its removal had begun.
	expect(await host.records.getPreview("orphan", "pr-7")).toMatchObject({
		name: "pr-7",
		environment: "prod",
		origin: "manual",
		expiresAt: "2026-11-10T00:00:00.000Z",
	});
	expect(environmentRemovalProblems(known.inventory, "prod")).toContain(
		"prod has preview(s) pr-7.",
	);
	// environmentsOf counts only an environment's receipts, whatever the previews say.
	const inventory = await projectInventory("orphan");
	expect(
		environmentsOf({ ...inventory, previews: [] }).map(
			(environment) => environment.name,
		),
	).toEqual(["prod"]);
});
