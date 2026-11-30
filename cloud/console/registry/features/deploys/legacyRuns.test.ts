import { useTestApp } from "telos/testing";
import { beforeAll, expect, it } from "vitest";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import { call, SESSION_KEY } from "~registry/testing/support.ts";
import { migrateWorkspace } from "../workspace/migrations.ts";
import type { ArchivedDeploy } from "./history.ts";

const host = memoryHost();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { Host: host },
});
beforeAll(async () => {
	await host.secrets.set(
		"telos-console",
		"deploys",
		"Runs",
		JSON.stringify([
			{
				id: "newer",
				project: "shop",
				environment: "dev",
				action: "deploy",
				origin: "manual",
				status: "succeeded",
				createdAt: "2026-05-03T00:00:00.000Z",
			},
		]),
	);
	await host.secrets.set(
		"telos-console",
		"jobs",
		"Jobs",
		JSON.stringify([
			{
				id: "old1",
				kind: "deploy",
				app: "shop",
				stage: "dev",
				repository: "acme/shop",
				directory: ".",
				status: "succeeded",
				createdAt: "2026-05-01T00:00:00.000Z",
				sha: "abc",
			},
			{
				id: "old2",
				kind: "reap",
				app: "shop",
				stage: "-",
				repository: "acme/shop",
				directory: ".",
				status: "failed",
				createdAt: "2026-05-02T00:00:00.000Z",
				error: "boom",
			},
		]),
	);
});

it("preserves older jobs in read-only deployment history", async () => {
	await migrateWorkspace();
	const listed = await call<{ deploys: ArchivedDeploy[] }>(
		app,
		"GET",
		"/projects/shop/deploys",
	);
	expect(
		listed.body.deploys.map((d) =>
			d.kind === "reap"
				? [d.id, d.kind, d.origin]
				: [d.id, d.kind, d.action, d.target.name],
		),
	).toEqual([
		["newer", "run", "deploy", "dev"],
		["old2", "reap", "manual"],
		["old1", "run", "deploy", "dev"],
	]);
	expect(await host.secrets.list("telos-console", "jobs")).toEqual(["Jobs"]);
	expect(await host.secrets.list("telos-console", "deploys")).toEqual([
		"Runs",
		"RunsV3",
	]);
});
