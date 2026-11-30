import {
	type DeploymentReceipt,
	insertProject,
	type ResourceInstanceRef,
	type ResourceRecord,
	writeConnection,
} from "telos/platform";
import { putStoredReceipt } from "telos/platform/fixtures";
import { useTestApp } from "telos/testing";
import { beforeEach, expect, it } from "vitest";
import { FakeExecutor } from "~registry/ports/executor/executor.fake.ts";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import { FakeProbe } from "~registry/ports/probe/probe.fake.ts";
import { call, SESSION_KEY } from "~registry/testing/support.ts";
import {
	environmentRemovalProblems,
	projectInventory,
} from "../projects/ownership.ts";

const host = memoryHost();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { Host: host, Executor: new FakeExecutor(), Probe: new FakeProbe() },
});

const dev = { kind: "environment", name: "dev" } as const;
const ref = (name: string): ResourceInstanceRef => ({
	kind: "database",
	name,
	owner: dev,
});
const instance = (name: string): ResourceRecord => ({
	...ref(name),
	provider: { neon: { region: "aws-us-east-2", connection: "neon" } },
	status: "ready",
	generation: "g1",
	source: "telos",
	createdAt: "2026-11-17T00:00:00.000Z",
	updatedAt: "2026-11-17T00:00:00.000Z",
});
/** Dev's current receipt: its application uses A as Orders. */
const receipt = (deployedAt: string, runId: string): DeploymentReceipt => ({
	version: 1,
	application: "tools",
	stage: "dev",
	target: dev,
	provider: "neon+aws",
	deployedAt,
	runId,
	catalogFingerprint: "fp",
	runtimes: [],
	databases: [
		{ name: "Orders", resource: "A", instance: ref("A"), generation: "g1" },
	],
	webApps: [],
});
const remove = (name: string) =>
	call<{ error: { message: string } }>(
		app,
		"POST",
		`/projects/tools/environments/dev/instances/database/${name}/delete`,
		{ confirm: name },
	);

beforeEach(async () => {
	Object.assign(host, memoryHost());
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
	await host.records.putResource("tools", instance("A"));
	await host.records.putResource("tools", instance("B"));
	await putStoredReceipt(
		host.records,
		"tools",
		receipt("2026-11-17T01:00:00.000Z", "run-1"),
	);
});

it("refuses to delete what a deploy that did not complete handed over, says what runs there is uncertain, and lets go once a deploy completes", async () => {
	// Bound to B and deployed: the stack applied, the receipt was never written.
	await host.records.putFootprint("tools", {
		target: dev,
		attempt: "run-2",
		instances: [ref("B")],
		at: "2026-11-17T02:00:00.000Z",
	});
	const refused = await remove("B");
	expect(refused.status).toBe(409);
	expect(refused.body.error.message).toMatch(
		/database B in dev may be used by what runs in dev: a deploy of dev \(run-2, started 2026-11-17T02:00:00.000Z\) that was to use it did not complete.+Deploy dev again successfully, or remove it, first\./u,
	);
	const listed = await call<{
		resources: { name: string; inUse: boolean }[];
	}>(app, "GET", "/projects/tools/environments/dev/instances");
	expect(listed.body.resources.find((view) => view.name === "B")).toMatchObject(
		{ inUse: true },
	);
	const environments = await call<{
		environments: { name: string; problems: string[] }[];
	}>(app, "GET", "/projects/tools/environments");
	expect(environments.body.environments).toMatchObject([
		{
			name: "dev",
			problems: [
				expect.stringMatching(
					/A deploy of dev \(run-2, .+\) did not complete: what is running there now is uncertain/u,
				),
			],
		},
	]);
	// The environment still holds what the attempt may have put up.
	expect(
		environmentRemovalProblems(await projectInventory("tools"), "dev"),
	).toContainEqual(expect.stringMatching(/did not complete/u));
	// A deploy that completed since (bound to A again): B is free.
	await putStoredReceipt(
		host.records,
		"tools",
		receipt("2026-11-17T03:00:00.000Z", "run-3"),
	);
	expect((await remove("B")).status).toBe(200);
});
