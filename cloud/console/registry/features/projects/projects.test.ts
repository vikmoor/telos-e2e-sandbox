import {
	insertProject,
	readProjects,
	removeProject,
	updateProject,
} from "telos/platform";
import { putStoredReceipt } from "telos/platform/fixtures";
import { useTestApp } from "telos/testing";
import { beforeEach, expect, it } from "vitest";
import { FakeExecutor } from "~registry/ports/executor/executor.fake.ts";
import { FakeGitHub } from "~registry/ports/github/github.fake.ts";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import {
	call,
	readyDatabase,
	receiptOf,
	SESSION_KEY,
	seedInspection,
} from "~registry/testing/support.ts";
import { connections, githubStore } from "../connections/store.ts";
import type { Deploy } from "../deploys/runs.ts";
import { migrateWorkspace } from "../workspace/migrations.ts";

const host = memoryHost();
const gh = new FakeGitHub();
const runner = new FakeExecutor();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { Host: host, GitHub: gh, Executor: runner },
});
beforeEach(async () => {
	connections.reset();
	await call(app, "POST", "/github/complete", { code: "good-code" });
	await githubStore.saveInstallation({
		id: 77,
		account: "acme",
		at: "2026-01-01T00:00:00.000Z",
	});
});

type Listed = {
	name: string;
	repository?: string;
	directory?: string;
	deployed: boolean;
};

it("creates projects, migrates old repository links, sets repositories, and forgets undeployed ones", async () => {
	// A link from before projects had records becomes a record on first read.
	await host.secrets.set(
		"telos-console",
		"repositories",
		"acme--site",
		JSON.stringify({
			repository: "acme/site",
			app: "site",
			directory: "www",
			linkedAt: "2026-01-01T00:00:00.000Z",
		}),
	);
	await putStoredReceipt(host.records, "shop", receiptOf({ stage: "dev" }));
	await migrateWorkspace();
	let listed = await call<{ projects: Listed[] }>(app, "GET", "/projects");
	expect(listed.body.projects).toEqual([
		{
			name: "shop",
			createdAt: "2026-01-01T00:00:00.000Z",
			deployed: true,
			recovered: false,
			lifecycle: { state: "active" },
		},
		{
			name: "site",
			createdAt: "2026-01-01T00:00:00.000Z",
			repository: "acme/site",
			directory: "www",
			deployed: false,
			recovered: false,
			lifecycle: { state: "active" },
		},
	]);
	expect(await host.secrets.list("telos-console", "repositories")).toEqual([
		"acme--site",
	]);

	const created = await call<{ project: { name: string } }>(
		app,
		"POST",
		"/projects",
		{
			name: "blog",
			repository: "acme/site",
			directory: "./",
		},
	);
	expect(created.body.project).toMatchObject({
		name: "blog",
		repository: "acme/site",
		directory: ".",
	});
	expect(
		(
			await call(app, "POST", "/projects", {
				name: "blog",
				repository: "acme/site",
			})
		).body,
	).toMatchObject({
		error: { code: "exists" },
	});
	expect(
		(
			await call(app, "POST", "/projects", {
				name: "Bad Name",
				repository: "acme/site",
			})
		).body,
	).toMatchObject({
		error: { code: "invalidName" },
	});
	expect(
		(await call(app, "POST", "/projects", { name: "x", repository: "nope" }))
			.body,
	).toMatchObject({ error: { code: "invalidName" } });

	// Legacy deployed projects can be linked, but repositories cannot be cleared.
	const set = await call<{ project: Listed }>(
		app,
		"PUT",
		"/projects/shop/repository",
		{
			repository: "acme/shop",
			directory: "examples/shop",
		},
	);
	expect(set.body.project).toMatchObject({
		repository: "acme/shop",
		directory: "examples/shop",
	});
	const cleared = await call<{ project: Listed }>(
		app,
		"PUT",
		"/projects/shop/repository",
		{},
	);
	expect(cleared.status).toBe(400);

	expect((await call(app, "DELETE", "/projects/shop")).body).toMatchObject({
		error: { code: "deployed" },
	});
	expect((await call(app, "DELETE", "/projects/blog")).status).toBe(204);
	listed = await call<{ projects: Listed[] }>(app, "GET", "/projects");
	expect(listed.body.projects.map((p) => p.name)).toEqual(["shop", "site"]);
});

it("detects a project's name from its repository and deploys an environment from the workspace", async () => {
	await call(app, "POST", "/github/complete", { code: "good-code" });
	await githubStore.saveInstallation({
		id: 77,
		account: "acme",
		at: "2026-01-01T00:00:00.000Z",
	});
	const detected = await call<{ name: string | null; branch: string }>(
		app,
		"GET",
		"/github/repositories/acme/shop/project?directory=examples/shop",
	);
	expect(detected.body).toEqual({ name: "shop", branch: "main" });
	const nothing = await call<{ name: string | null }>(
		app,
		"GET",
		"/github/repositories/acme/shop/project?directory=elsewhere",
	);
	expect(nothing.body.name).toBeNull();

	expect(
		(await call(app, "POST", "/projects/shop/environments/dev/deploy", {}))
			.body,
	).toMatchObject({ error: { code: "noEnvironment" } });
	await call(app, "PUT", "/projects/shop/repository", {
		repository: "acme/shop",
		directory: "examples/shop",
	});
	expect(
		(await call(app, "POST", "/projects/shop/environments/dev/deploy", {}))
			.body,
	).toMatchObject({ error: { code: "noEnvironment" } });
	await host.records.putConfig("shop", {
		version: 5,
		environments: {
			dev: { provider: { aws: { region: "us-east-2" } }, branch: "develop" },
			prod: { branch: "main", provider: { aws: { region: "us-east-2" } } },
		},
	});
	const dev = await call<{ deploy: Deploy }>(
		app,
		"POST",
		"/projects/shop/environments/dev/deploy",
		{},
	);
	expect(dev.body.deploy).toMatchObject({
		action: "deploy",
		target: { kind: "environment", name: "dev" },
		origin: "manual",
		branch: "develop",
		sha: "head-of-develop",
		status: "queued",
	});
	for (const sha of ["head-of-main", "head-of-develop"])
		await seedInspection(host, {
			project: "shop",
			repository: "acme/shop",
			directory: "examples/shop",
			sha,
		});
	// The application declares the Shop database, which deploys bind to rather than create.
	await readyDatabase(host, "shop", "dev", "Shop");
	await call(app, "POST", "/workspace/sync", {});
	expect(runner.starts.at(-1)?.command).toBe(
		"deploy --stage dev --origin manual --sha head-of-develop --branch develop",
	);
	// Its requirements are read now: production is refused until its own Shop is there.
	expect(
		(await call(app, "POST", "/projects/shop/environments/prod/deploy", {}))
			.body,
	).toMatchObject({ error: { code: "notReady" } });
	await readyDatabase(host, "shop", "prod", "Shop");
	// The production environment follows its configured branch.
	const prod = await call<{ deploy: Deploy }>(
		app,
		"POST",
		"/projects/shop/environments/prod/deploy",
		{},
	);
	expect(prod.body.deploy).toMatchObject({
		branch: "main",
		sha: "head-of-main",
	});
});

it("creates a project with no repository, as a place for resources", async () => {
	const created = await call<{
		project: { name: string; repository?: string };
	}>(app, "POST", "/projects", { name: "warehouse" });
	expect(created.status).toBe(200);
	expect(created.body.project.name).toBe("warehouse");
	expect(created.body.project.repository).toBeUndefined();
	expect(
		(
			await call(app, "POST", "/projects", {
				name: "nowhere",
				directory: "apps/x",
			})
		).status,
	).toBe(422);
});

it("keeps both of two projects created at once, and refuses the second creation of one name", async () => {
	const names = ["alpha", "beta", "gamma", "delta"];
	await Promise.all(
		names.map((name) => call(app, "POST", "/projects", { name })),
	);
	const listed = await readProjects(host);
	for (const name of names)
		expect(listed.map((record) => record.name)).toContain(name);
	const twice = await Promise.all(
		[1, 2].map(() => call(app, "POST", "/projects", { name: "twice" })),
	);
	expect(twice.map((response) => response.status).sort()).toEqual([200, 409]);
	// An update and a creation at once keep both.
	await Promise.all([
		updateProject(host, "alpha", (existing) => ({
			name: "alpha",
			createdAt: existing?.createdAt ?? "",
			repository: "acme/alpha",
			directory: ".",
		})),
		insertProject(host, {
			name: "epsilon",
			createdAt: "2026-01-01T00:00:00.000Z",
		}),
	]);
	const after = await readProjects(host);
	expect(after.find((record) => record.name === "alpha")).toMatchObject({
		repository: "acme/alpha",
	});
	expect(after.map((record) => record.name)).toContain("epsilon");
	// Putting back a removed record does not replace one written since.
	const removed = await removeProject(host, "beta");
	if (!removed) throw new Error("beta was not recorded");
	await insertProject(host, { ...removed, repository: "acme/beta" });
	expect((await insertProject(host, removed)).created).toBe(false);
	expect(
		(await readProjects(host)).find((record) => record.name === "beta"),
	).toMatchObject({
		repository: "acme/beta",
	});
});

it("reads a stored directory only with the repository it is in, leaving the stored index as it was", async () => {
	const stored = [
		{
			name: "orphan",
			directory: "apps/orphan",
			createdAt: "2026-01-01T00:00:00.000Z",
		},
		{
			name: "rooted",
			repository: "acme/rooted",
			directory: "apps/rooted",
			createdAt: "2026-01-01T00:00:00.000Z",
		},
	];
	const raw = JSON.stringify(stored);
	await host.secrets.set("telos-console", "apps", "Applications", raw);
	const read = await readProjects(host);
	// An entry stored before lifecycles has none: it reads as active.
	expect(read.find((record) => record.name === "orphan")).toEqual({
		name: "orphan",
		createdAt: "2026-01-01T00:00:00.000Z",
		lifecycle: { state: "active" },
	});
	expect(read.find((record) => record.name === "rooted")).toEqual({
		...stored[1],
		lifecycle: { state: "active" },
	});
	expect(await host.secrets.get("telos-console", "apps", "Applications")).toBe(
		raw,
	);
	const listed = (
		await call<{ projects: { name: string; directory?: string }[] }>(
			app,
			"GET",
			"/projects",
		)
	).body.projects.find((project) => project.name === "orphan");
	expect(listed).not.toHaveProperty("directory");
});

it("finishes forgetting a project cut short, on a second forget, and forgets what an earlier console left before creating the name again", async () => {
	const source = (sha: string) => ({
		project: "ghost",
		repository: "acme/ghost",
		directory: ".",
		sha,
	});
	const leftovers = async () =>
		(
			await Promise.all(
				["one", "two"].map(async (sha) => {
					const { readInspection } = await import(
						"../resources/requirements.ts"
					);
					return readInspection(source(sha));
				}),
			)
		).filter(Boolean).length;
	expect((await call(app, "POST", "/projects", { name: "ghost" })).status).toBe(
		200,
	);
	await seedInspection(host, source("one"));
	// Forgetting is cut short while removing what it kept: its read commits stay under the name, which stays reserved.
	const unset = host.secrets.unset.bind(host.secrets);
	host.secrets.unset = async (project, stage, name) => {
		if (stage === "inspections") throw new Error("crashed");
		return unset(project, stage, name);
	};
	expect((await call(app, "DELETE", "/projects/ghost")).status).toBe(500);
	host.secrets.unset = unset;
	expect(
		(await readProjects(host)).find((record) => record.name === "ghost")
			?.lifecycle.state,
	).toBe("forgetting");
	expect(await leftovers()).toBe(1);
	// Forgetting again resumes it, and finishes.
	expect((await call(app, "DELETE", "/projects/ghost")).status).toBe(204);
	expect(await leftovers()).toBe(0);
	expect(
		(await readProjects(host)).some((record) => record.name === "ghost"),
	).toBe(false);
	// Left by a console from before forgetting was a lifecycle (no entry), then the name is created anew: the new project inherits none of it.
	await seedInspection(host, source("two"));
	expect(await leftovers()).toBe(1);
	expect((await call(app, "POST", "/projects", { name: "ghost" })).status).toBe(
		200,
	);
	expect(await leftovers()).toBe(0);
});
