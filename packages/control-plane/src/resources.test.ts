import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as pulumi from "@pulumi/pulumi";
import {
	type DeploymentReceipt,
	type Host,
	inState,
	instanceStage,
	type ManagedInstance,
	type Provider,
	placementOf,
	type ResourceInstanceRef,
	type ResourceRecord,
	removedWithOwner,
	type Target,
	targetStage,
} from "telos/platform";
import {
	putStoredReceipt,
	readResourceAccess,
	withFixtures,
} from "telos/platform/fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bindDatabases, scopeFor } from "./index.ts";
import { localHost as hostAt } from "./local-host.ts";

/** The local host, with the writes tests set records up with. */
const localHost = (root: string) => withFixtures(hostAt(root));

import { instanceDeletionProblems } from "./ownership.ts";
import {
	destroyResource,
	forgetResource,
	provisionResource,
	type ResourceRun,
	type ResourceRunner,
	resolveDatabases,
	resourceKey,
	resourceProgram,
	resourceStack,
	type SecretLookup,
	unboundMessage,
} from "./resources.ts";

pulumi.runtime.setMocks({
	newResource: (args) => ({ id: `${args.name}-id`, state: args.inputs }),
	call: (args) => args.inputs,
});

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "telos-resources-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const neon: Provider = {
	name: "neon",
	supports: ["database"],
	requiredSecrets: () => ["connection:neon"],
};
const spec = { neon: { region: "aws-us-east-2", connection: "neon" } };
const keys: SecretLookup = async (_host, _project, _environment, name) =>
	name === "connection:neon" ? "key" : undefined;

/** A runner that records what it was asked to do and answers with a URL per instance. */
function fakeRunner(fail?: string) {
	const runs: { action: "up" | "destroy"; run: ResourceRun }[] = [];
	const runner: ResourceRunner = {
		up: async (run) => {
			runs.push({ action: "up", run });
			if (fail) throw new Error(fail);
			const id = `${instanceStage(run.instance)}-${run.instance.name}`;
			return {
				access: {
					url: `postgres://pooled/${id}`,
					directUrl: `postgres://direct/${id}`,
				},
				details: { "project.shop": `project-${id}` },
			};
		},
		destroy: async (run) => {
			runs.push({ action: "destroy", run });
			if (fail) throw new Error(fail);
		},
	};
	return { runner, runs };
}

const dev = { kind: "environment", name: "dev" } as const;
/** The Shop database of an environment, as a fork names it. */
const forkOf = (environment: string) =>
	({
		kind: "database",
		name: "Shop",
		owner: { kind: "environment", name: environment },
	}) as const;

const base = () => ({
	root,
	host: localHost(root),
	project: "shop",
	kind: "database" as const,
	provider: neon,
	readSecret: keys,
	now: () => new Date("2026-11-17T00:00:00.000Z"),
});

describe("provisionResource", () => {
	it("records the instance, seals its access, and keeps the provider's details", async () => {
		const { runner, runs } = fakeRunner();
		const options = base();
		const instance = await provisionResource({
			...options,
			target: { kind: "environment", name: "dev" },
			name: "Shop",
			spec,
			runner,
		});
		expect(instance).toEqual({
			kind: "database",
			name: "Shop",
			owner: { kind: "environment", name: "dev" },
			provider: spec,
			status: "ready",
			source: "telos",
			createdAt: "2026-11-17T00:00:00.000Z",
			updatedAt: "2026-11-17T00:00:00.000Z",
			details: { "project.shop": "project-dev-Shop" },
			// The connection generation it was committed with.
			generation: expect.stringMatching(/^[0-9a-f]{32}$/u),
		});
		expect(runs[0]?.run.secrets).toEqual({ "connection:neon": "key" });
		expect(await options.host.records.listResources("shop")).toEqual([
			instance,
		]);
		expect(await readResourceAccess(options.host, "shop", instance)).toEqual({
			url: "postgres://pooled/dev-Shop",
			directUrl: "postgres://direct/dev-Shop",
		});
		// The connection is not one of the environment's own secrets.
		expect(await options.host.secrets.list("shop", "dev")).toEqual([]);
	});

	it("keeps a failure on the record and lets a retry finish it", async () => {
		const options = base();
		const failing = fakeRunner("quota exceeded");
		await expect(
			provisionResource({
				...options,
				target: { kind: "environment", name: "dev" },
				name: "Shop",
				spec,
				runner: failing.runner,
			}),
		).rejects.toThrow("quota exceeded");
		expect(
			await options.host.records.getResource("shop", "dev", "database", "Shop"),
		).toMatchObject({ status: "failed", error: "quota exceeded" });
		const retried = await provisionResource({
			...options,
			target: { kind: "environment", name: "dev" },
			name: "Shop",
			spec,
			runner: fakeRunner().runner,
		});
		expect(retried.status).toBe("ready");
		expect(retried).not.toHaveProperty("error");
		expect(retried).not.toHaveProperty("during");
	});

	it("fails before creating anything when the provider's credential is missing", async () => {
		const { runner, runs } = fakeRunner();
		await expect(
			provisionResource({
				...base(),
				target: { kind: "environment", name: "dev" },
				name: "Shop",
				spec,
				runner,
				readSecret: async () => undefined,
			}),
		).rejects.toThrow(/needs secret\(s\) connection:neon/u);
		expect(runs).toEqual([]);
	});

	it("changes nothing when run again on a ready instance whose provider key is missing", async () => {
		const options = base();
		const { runner, runs } = fakeRunner();
		const target = { kind: "environment", name: "dev" } as const;
		await provisionResource({ ...options, target, name: "Shop", spec, runner });
		const ready = await options.host.records.getResource(
			"shop",
			"dev",
			"database",
			"Shop",
		);
		expect(ready).toMatchObject({ status: "ready" });
		await expect(
			provisionResource({
				...options,
				target,
				name: "Shop",
				spec,
				runner,
				readSecret: async () => undefined,
			}),
		).rejects.toThrow(/needs secret\(s\)/u);
		expect(runs).toHaveLength(1);
		// Nothing was attempted: it is still the same ready record, not failed or unbound.
		expect(
			await options.host.records.getResource("shop", "dev", "database", "Shop"),
		).toEqual(ready);
	});

	it("does not take options written in another order for a move", async () => {
		const options = base();
		const { runner, runs } = fakeRunner();
		await provisionResource({
			...options,
			target: { kind: "environment", name: "dev" },
			name: "Shop",
			spec: { neon: { region: "aws-us-east-2", connection: "neon" } },
			runner,
		});
		const again = await provisionResource({
			...options,
			target: { kind: "environment", name: "dev" },
			name: "Shop",
			spec: { neon: { connection: "neon", region: "aws-us-east-2" } },
			runner,
		});
		expect(again.status).toBe("ready");
		expect(runs.map((run) => run.action)).toEqual(["up", "up"]);
	});

	it("refuses to move an instance to another provider", async () => {
		const options = base();
		const { runner } = fakeRunner();
		await provisionResource({
			...options,
			target: { kind: "environment", name: "dev" },
			name: "Shop",
			spec,
			runner,
		});
		await expect(
			provisionResource({
				...options,
				target: { kind: "environment", name: "dev" },
				name: "Shop",
				spec: { aws: { region: "us-east-2" } },
				provider: { name: "aws", supports: ["database"] },
				runner,
			}),
		).rejects.toThrow(/already exists in dev on neon/u);
	});

	it("rejects names and providers that cannot be a database", async () => {
		const options = base();
		await expect(
			provisionResource({
				...options,
				target: { kind: "environment", name: "dev" },
				name: "shop-db",
				spec,
				runner: fakeRunner().runner,
			}),
		).rejects.toThrow(/must start with a letter/u);
		await expect(
			provisionResource({
				...options,
				target: { kind: "environment", name: "dev" },
				name: "Shop",
				spec: { cloudflare: {} },
				provider: { name: "cloudflare", supports: [] },
				runner: fakeRunner().runner,
			}),
		).rejects.toThrow(/cannot create a database/u);
	});

	it("forks from a ready base instance and hands it to the runner", async () => {
		const options = base();
		const { runner, runs } = fakeRunner();
		await expect(
			provisionResource({
				...options,
				target: { kind: "preview", name: "pr-7", environment: "dev" },
				name: "Shop",
				spec,
				forkOf: forkOf("dev"),
				runner,
			}),
		).rejects.toThrow(/cannot be forked from dev/u);
		await provisionResource({
			...options,
			target: { kind: "environment", name: "dev" },
			name: "Shop",
			spec,
			runner,
		});
		const fork = await provisionResource({
			...options,
			target: { kind: "preview", name: "pr-7", environment: "dev" },
			name: "Shop",
			spec,
			forkOf: forkOf("dev"),
			runner,
		});
		expect(fork).toMatchObject({
			owner: { kind: "preview", name: "pr-7", environment: "dev" },
			forkOf: forkOf("dev"),
			status: "ready",
		});
		expect(runs.at(-1)?.run.base?.details).toEqual({
			"project.shop": "project-dev-Shop",
		});
	});
});

/** A receipt as a deploy stores it: each database answered by the instance named, else the target's own of its resource. */
const receipt = (
	stage: string,
	databases: readonly {
		readonly name: string;
		readonly resource?: string;
		readonly instance?: ResourceInstanceRef;
	}[],
	target: Target = { kind: "environment", name: stage },
): DeploymentReceipt => ({
	version: 1,
	application: "shop",
	stage,
	target,
	provider: "aws",
	deployedAt: "2026-11-17T00:00:00.000Z",
	catalogFingerprint: "cat",
	runtimes: [],
	databases: databases.map((database) => {
		const resource = database.resource ?? database.name;
		return {
			name: database.name,
			resource,
			instance: database.instance ?? {
				kind: "database",
				name: resource,
				owner: target,
			},
			generation: "g1",
		};
	}),
	webApps: [],
});

describe("destroyResource", () => {
	async function seeded() {
		const options = base();
		const { runner, runs } = fakeRunner();
		await provisionResource({
			...options,
			target: { kind: "environment", name: "dev" },
			name: "Shop",
			spec,
			runner,
		});
		return { options, runner, runs };
	}

	it("removes the stack, the sealed connection, and the record", async () => {
		const { options, runner, runs } = await seeded();
		await destroyResource({
			...options,
			target: dev,
			name: "Shop",
			runner,
		});
		expect(runs.at(-1)?.action).toBe("destroy");
		expect(await options.host.records.listResources("shop")).toEqual([]);
		expect(
			await readResourceAccess(options.host, "shop", {
				kind: "database",
				name: "Shop",
				owner: dev,
			}),
		).toBeUndefined();
	});

	it("refuses while the deployed application is bound to it", async () => {
		const { options, runner } = await seeded();
		await putStoredReceipt(
			options.host.records,
			"shop",
			receipt("dev", [{ name: "Orders", resource: "Shop" }]),
		);
		await expect(
			destroyResource({ ...options, target: dev, name: "Shop", runner }),
		).rejects.toThrow(
			/is used by the deployed application in dev \(as Orders\)/u,
		);
		// Removing the whole environment is the one case that may take its instances with it.
		await destroyResource({
			...options,
			target: dev,
			name: "Shop",
			runner,
			withEnvironment: true,
		});
		expect(await options.host.records.listResources("shop")).toEqual([]);
	});

	it("refuses while another environment's instance is forked from it", async () => {
		const { options, runner } = await seeded();
		await provisionResource({
			...options,
			target: { kind: "preview", name: "pr-7", environment: "dev" },
			name: "Shop",
			spec,
			forkOf: forkOf("dev"),
			runner,
		});
		await expect(
			destroyResource({ ...options, target: dev, name: "Shop", runner }),
		).rejects.toThrow(/base of the fork\(s\) in pr-7/u);
	});

	it("keeps the record, marked failed, when removal fails", async () => {
		const { options } = await seeded();
		await expect(
			destroyResource({
				...options,
				target: dev,
				name: "Shop",
				runner: fakeRunner("still has connections").runner,
			}),
		).rejects.toThrow("still has connections");
		expect(
			await options.host.records.getResource("shop", "dev", "database", "Shop"),
		).toMatchObject({
			status: "failed",
			during: "destroy",
			error: "still has connections",
		});
	});

	it("removes a failed removal again, and never creates it again", async () => {
		const { options, runner } = await seeded();
		await destroyResource({
			...options,
			target: dev,
			name: "Shop",
			runner: fakeRunner("still has connections").runner,
		}).catch(() => undefined);
		await expect(
			provisionResource({
				...options,
				target: dev,
				name: "Shop",
				spec,
				runner,
			}),
		).rejects.toThrow(
			/Removing database Shop in dev failed[\s\S]*Delete it again/u,
		);
		await destroyResource({ ...options, target: dev, name: "Shop", runner });
		expect(await options.host.records.listResources("shop")).toEqual([]);
	});

	it("records a failed provision as one", async () => {
		const options = base();
		await provisionResource({
			...options,
			target: dev,
			name: "Shop",
			spec,
			runner: fakeRunner("quota").runner,
		}).catch(() => undefined);
		expect(
			await options.host.records.getResource("shop", "dev", "database", "Shop"),
		).toMatchObject({ status: "failed", during: "provision", error: "quota" });
	});
});

describe("resolveDatabases", () => {
	it("binds by name unless the environment says otherwise, and reports what is missing", async () => {
		const options = base();
		const { runner } = fakeRunner();
		for (const name of ["Shop", "Warehouse"])
			await provisionResource({
				...options,
				target: { kind: "environment", name: "dev" },
				name,
				spec,
				runner,
			});
		const { bound, unbound } = await resolveDatabases({
			host: options.host,
			project: "shop",
			target: dev,
			bindings: { databases: { Reports: "Warehouse" } },
			declared: ["Shop", "Reports", "TelosJobs"],
		});
		expect(
			bound.map((entry) => [entry.declared, entry.resource, entry.access.url]),
		).toEqual([
			["Shop", "Shop", "postgres://pooled/dev-Shop"],
			["Reports", "Warehouse", "postgres://pooled/dev-Warehouse"],
		]);
		expect(unbound).toEqual([
			{
				declared: "TelosJobs",
				resource: "TelosJobs",
				status: "missing",
				instance: { kind: "database", name: "TelosJobs", owner: dev },
			},
		]);
		expect(unboundMessage("dev", unbound)).toContain(
			"telos resource create database TelosJobs --env dev",
		);
	});

	it("does not bind to an instance that is not ready", async () => {
		const options = base();
		await provisionResource({
			...options,
			target: { kind: "environment", name: "dev" },
			name: "Shop",
			spec,
			runner: fakeRunner("boom").runner,
		}).catch(() => undefined);
		const { bound, unbound } = await resolveDatabases({
			host: options.host,
			project: "shop",
			target: dev,
			declared: ["Shop"],
		});
		expect(bound).toEqual([]);
		expect(unbound).toEqual([
			{
				declared: "Shop",
				resource: "Shop",
				status: "not-ready",
				instance: { kind: "database", name: "Shop", owner: dev },
				state: { status: "failed", during: "provision", error: "boom" },
			},
		]);
	});
});

describe("resourceProgram", () => {
	const instance: ManagedInstance = {
		source: "telos",
		kind: "database",
		name: "Shop",
		owner: dev,
		provider: spec,
		status: "provisioning",
		claim: { id: "job-1", at: "2026-11-17T00:00:00.000Z", by: "job" },
		createdAt: "2026-11-17T00:00:00.000Z",
		updatedAt: "2026-11-17T00:00:00.000Z",
	};
	const value = <T>(output: unknown) =>
		new Promise<T>((resolve) => (output as pulumi.Output<T>).apply(resolve));

	it("asks the provider for one database, named apart, and outputs its access", async () => {
		const seen: Record<string, unknown>[] = [];
		const provider: Provider = {
			name: "neon",
			supports: ["database"],
			realize: (context) => {
				seen.push({
					kind: context.kind,
					stage: context.stage,
					application: context.plan.application,
					databases: context.plan.databases.map((database) => database.name),
					group: context.group,
					key: context.readSecret("connection:neon"),
					base: context.fork?.details,
					from: context.fork?.from,
					sourceIsFork: context.fork?.sourceIsFork,
					recorded: context.fork?.recorded,
					previews: context.previews,
				});
				return {
					databases: {
						Shop: {
							url: pulumi.output("postgres://pooled"),
							directUrl: pulumi.output("postgres://direct"),
						},
					},
					details: { "project.shop": "p1" },
				};
			},
		};
		const outputs = await resourceProgram(
			{
				root,
				host: localHost(root),
				project: "shop",
				instance: {
					...instance,
					owner: { kind: "preview", name: "pr-7", environment: "dev" },
					forkOf: forkOf("dev"),
				},
				provider,
				secrets: { "connection:neon": "key" },
				base: {
					...inState(instance, { status: "ready", generation: "g1" }),
					details: { "project.shop": "p0" },
				},
				log: () => undefined,
			},
			root,
		)();
		expect(seen).toEqual([
			{
				kind: "database",
				stage: "pr-7",
				application: "shop",
				databases: ["Shop"],
				group: "shop",
				key: "key",
				base: { "project.shop": "p0" },
				from: forkOf("dev"),
				sourceIsFork: false,
				// Never provisioned before: nothing recorded of its own.
				recorded: undefined,
				// A fork is not a preview's whole stage: nothing poses as a receipt.
				previews: undefined,
			},
		]);
		expect(await value(outputs.url)).toBe("postgres://pooled");
		expect(await value(outputs.directUrl)).toBe("postgres://direct");
		expect(await value(outputs.details)).toEqual({ "project.shop": "p1" });
	});

	it("names state and stacks so no environment can collide with them", () => {
		expect(resourceKey(instance)).toBe("_resources/dev/database.Shop");
		expect(resourceStack(instance)).toBe("dev.database.Shop");
	});
});

describe("bindDatabases", () => {
	const aws: Provider = {
		name: "aws",
		supports: ["database", "runtime", "webApp"],
		realize: () => ({}),
	};
	// Credentials are read as the stage reads its secrets; these tests hold none.
	const keyless: Provider = { name: "neon", supports: ["database"] };
	const config = (data: "fork" | "fresh") => ({
		environments: {
			dev: {
				provider: aws,
				bindings: { databases: { Reports: "Warehouse" } },
				previews: { data },
			},
		},
	});

	it("stops an environment's deploy on an unbound name and creates nothing", async () => {
		const options = base();
		const { runner, runs } = fakeRunner();
		await expect(
			bindDatabases({
				root,
				host: options.host,
				project: "shop",
				scope: scopeFor(config("fork"), dev),
				declared: ["Shop", "Reports"],
				runner,
			}),
		).rejects.toThrow(
			/database Shop: no such resource in dev[\s\S]*database Reports \(bound to Warehouse\)/u,
		);
		expect(runs).toEqual([]);
	});

	it("stops on two declared names answered by one resource before making anything", async () => {
		const options = base();
		const { runner, runs } = fakeRunner();
		await provisionResource({
			...options,
			target: dev,
			name: "Warehouse",
			spec,
			runner,
		});
		const before = runs.length;
		for (const target of [
			dev,
			{ kind: "preview", name: "pr-7", environment: "dev" } as const,
		])
			await expect(
				bindDatabases({
					root,
					host: options.host,
					project: "shop",
					scope: scopeFor(config("fork"), target),
					declared: ["Warehouse", "Reports"],
					runner,
					materialize: async () => keyless,
				}),
			).rejects.toThrow(
				"the database Warehouse would answer Warehouse and Reports",
			);
		expect(runs.length).toBe(before);
	});

	it("does not make a preview's instance again when its removal failed, and says why", async () => {
		const options = base();
		const { runner, runs } = fakeRunner();
		await provisionResource({
			...options,
			target: dev,
			name: "Shop",
			spec,
			runner,
		});
		const pr7 = { kind: "preview", name: "pr-7", environment: "dev" } as const;
		await provisionResource({
			...options,
			target: pr7,
			name: "Shop",
			spec,
			forkOf: forkOf("dev"),
			runner,
		});
		await destroyResource({
			...options,
			target: pr7,
			name: "Shop",
			runner: fakeRunner("busy").runner,
		}).catch(() => undefined);
		const before = runs.length;
		await expect(
			bindDatabases({
				root,
				host: options.host,
				project: "shop",
				scope: scopeFor(config("fork"), pr7),
				declared: ["Shop"],
				runner,
				materialize: async () => keyless,
			}),
		).rejects.toThrow(/removing resource Shop in pr-7 failed \(busy\)/u);
		expect(runs.length).toBe(before);
	});

	it("finishes a preview's own instance an interrupted deploy left provisioning, and nothing another operation holds", async () => {
		const options = base();
		const { runner, runs } = fakeRunner();
		await provisionResource({
			...options,
			target: dev,
			name: "Shop",
			spec,
			runner,
		});
		const pr7 = { kind: "preview", name: "pr-7", environment: "dev" } as const;
		/** The record a deploy stopped mid-provision leaves: in flight under its claim. */
		const leftBy = (by: "deploy" | "job" | "cli") =>
			options.host.records.putResource("shop", {
				kind: "database",
				name: "Shop",
				owner: pr7,
				provider: spec,
				status: "provisioning",
				claim: { id: `${by}-1`, at: "2026-11-16T00:00:00.000Z", by },
				forkOf: forkOf("dev"),
				createdAt: "2026-11-16T00:00:00.000Z",
				updatedAt: "2026-11-16T00:00:00.000Z",
			});
		const bind = () =>
			bindDatabases({
				root,
				host: options.host,
				project: "shop",
				scope: scopeFor(config("fork"), pr7),
				declared: ["Shop"],
				runner,
				materialize: async () => keyless,
			});
		for (const by of ["job", "cli"] as const) {
			await leftBy(by);
			const before = runs.length;
			await expect(bind()).rejects.toThrow(
				/database Shop: the resource is provisioning, not ready/u,
			);
			expect(runs.length).toBe(before);
		}
		await leftBy("deploy");
		const bound = await bind();
		expect(bound.map((entry) => [entry.declared, entry.answeredBy])).toEqual([
			["Shop", { kind: "database", name: "Shop", owner: pr7 }],
		]);
		expect(runs.at(-1)?.run.instance).toMatchObject({
			owner: pr7,
			forkOf: forkOf("dev"),
			claim: { by: "deploy", tookOver: "deploy-1" },
		});
		expect(
			await options.host.records.getResource(
				"shop",
				"pr-7",
				"database",
				"Shop",
			),
		).toMatchObject({ status: "ready", forkOf: forkOf("dev") });
	});

	it("gives a preview its own forks of the base environment's resources, once each", async () => {
		const options = base();
		const { runner, runs } = fakeRunner();
		for (const name of ["Shop", "Warehouse"])
			await provisionResource({
				...options,
				target: { kind: "environment", name: "dev" },
				name,
				spec,
				runner,
			});
		const scoped = scopeFor(config("fork"), {
			kind: "preview",
			name: "pr-7",
			environment: "dev",
		});
		const materialized: string[] = [];
		const bind = () =>
			bindDatabases({
				root,
				host: options.host,
				project: "shop",
				scope: scoped,
				declared: ["Shop", "Reports"],
				runner,
				materialize: async (given) => {
					materialized.push(placementOf(given).provider);
					return keyless;
				},
			});
		const bound = await bind();
		expect(
			bound.map((entry) => [
				entry.declared,
				entry.resource,
				entry.instance.forkOf && targetStage(entry.instance.forkOf.owner),
				removedWithOwner(entry.instance),
				entry.instance.owner,
				entry.access.url,
			]),
		).toEqual([
			[
				"Shop",
				"Shop",
				"dev",
				true,
				{ kind: "preview", name: "pr-7", environment: "dev" },
				"postgres://pooled/pr-7-Shop",
			],
			[
				"Reports",
				"Warehouse",
				"dev",
				true,
				{ kind: "preview", name: "pr-7", environment: "dev" },
				"postgres://pooled/pr-7-Warehouse",
			],
		]);
		expect(materialized).toEqual(["neon", "neon"]);
		// A second deploy of the preview finds its instances and provisions nothing.
		const before = runs.length;
		await bind();
		expect(runs.length).toBe(before);
	});

	it("starts a preview's databases empty when the base says fresh", async () => {
		const options = base();
		const { runner } = fakeRunner();
		await provisionResource({
			...options,
			target: { kind: "environment", name: "dev" },
			name: "Shop",
			spec,
			runner,
		});
		const [bound] = await bindDatabases({
			root,
			host: options.host,
			project: "shop",
			scope: scopeFor(config("fresh"), {
				kind: "preview",
				name: "pr-8",
				environment: "dev",
			}),
			declared: ["Shop"],
			runner,
			materialize: async () => keyless,
		});
		expect(bound?.instance.forkOf).toBeUndefined();
		expect(bound && removedWithOwner(bound.instance)).toBe(true);
		// Empty, so nothing names its base but the owner it is recorded under.
		expect(bound?.instance.owner).toEqual({
			kind: "preview",
			name: "pr-8",
			environment: "dev",
		});
	});

	it("records an environment's own fork as the environment's", async () => {
		const options = base();
		const { runner } = fakeRunner();
		await provisionResource({
			...options,
			target: { kind: "environment", name: "dev" },
			name: "Shop",
			spec,
			runner,
		});
		const copy = await provisionResource({
			...options,
			target: { kind: "environment", name: "staging" },
			name: "Shop",
			spec,
			forkOf: forkOf("dev"),
			runner,
		});
		expect(copy.owner).toEqual({ kind: "environment", name: "staging" });
		// Forking decides the data it starts with, not how long it lasts: an environment's instance is kept.
		expect(removedWithOwner(copy)).toBe(false);
	});

	it("refuses to provision or bind an instance someone else of the same name owns", async () => {
		const options = base();
		const { runner } = fakeRunner();
		await provisionResource({
			...options,
			target: dev,
			name: "Shop",
			spec,
			runner,
		});
		await provisionResource({
			...options,
			target: { kind: "preview", name: "pr-9", environment: "dev" },
			name: "Shop",
			spec,
			forkOf: forkOf("dev"),
			runner,
		});
		// The same stage name, read as another preview's base.
		const other = {
			kind: "preview",
			name: "pr-9",
			environment: "staging",
		} as const;
		await expect(
			provisionResource({
				...options,
				target: other,
				name: "Shop",
				spec,
				runner,
			}),
		).rejects.toThrow(
			/belongs to preview pr-9 of dev, not preview pr-9 of staging/u,
		);
		const { bound, unbound } = await resolveDatabases({
			host: options.host,
			project: "shop",
			target: other,
			declared: ["Shop"],
		});
		expect(bound).toEqual([]);
		expect(unbound).toMatchObject([{ status: "foreign" }]);
		expect(unboundMessage("pr-9", unbound)).toMatch(
			/belongs to preview pr-9 of dev/u,
		);
	});

	it("keeps preview names and the pull request pattern from environments' resources", async () => {
		const options = base();
		const { runner } = fakeRunner();
		await expect(
			provisionResource({
				...options,
				target: { kind: "environment", name: "pr-12" },
				name: "Shop",
				spec,
				runner,
			}),
		).rejects.toThrow(/reserved for pull request previews/u);
		await options.host.records.putPreview("shop", {
			name: "demo",
			environment: "dev",
			origin: "manual",
			createdAt: "2026-11-17T00:00:00.000Z",
			expiresAt: "2026-11-24T00:00:00.000Z",
			resources: [],
		});
		await expect(
			provisionResource({
				...options,
				target: { kind: "environment", name: "demo" },
				name: "Shop",
				spec,
				runner,
			}),
		).rejects.toThrow(/"demo" is a preview of dev/u);
	});

	it("tells a preview to create the resource in its base when the base has none", async () => {
		const options = base();
		await expect(
			bindDatabases({
				root,
				host: options.host,
				project: "shop",
				scope: scopeFor(config("fork"), {
					kind: "preview",
					name: "pr-9",
					environment: "dev",
				}),
				declared: ["Shop"],
				runner: fakeRunner().runner,
				materialize: async () => keyless,
			}),
		).rejects.toThrow(/create them in dev/u);
	});
});

describe("preview rules per database", () => {
	const aws: Provider = {
		name: "aws",
		supports: ["database", "runtime", "webApp"],
		realize: () => ({}),
	};
	const keyless: Provider = { name: "neon", supports: ["database"] };

	it("shares, forks, or starts fresh as each resource's rule says, falling back to the environment's", async () => {
		const options = base();
		const { runner, runs } = fakeRunner();
		for (const name of ["Shop", "Reports", "Sessions"])
			await provisionResource({
				...options,
				target: { kind: "environment", name: "dev" },
				name,
				spec,
				runner,
			});
		const before = runs.length;
		const scope = scopeFor(
			{
				environments: {
					dev: {
						provider: aws,
						previews: {
							data: "fork",
							databases: { Reports: "share", Sessions: "fresh" },
						},
					},
				},
			},
			{ kind: "preview", name: "pr-7", environment: "dev" },
		);
		const bound = await bindDatabases({
			root,
			host: options.host,
			project: "shop",
			scope,
			declared: ["Shop", "Reports", "Sessions"],
			runner,
			materialize: async () => keyless,
		});
		expect(
			bound.map((entry) => [
				entry.declared,
				instanceStage(entry.instance),
				entry.instance.forkOf ? targetStage(entry.instance.forkOf.owner) : null,
				entry.access.url,
			]),
		).toEqual([
			["Shop", "pr-7", "dev", "postgres://pooled/pr-7-Shop"],
			// Shared: the base's own instance and connection, nothing created.
			["Reports", "dev", null, "postgres://pooled/dev-Reports"],
			["Sessions", "pr-7", null, "postgres://pooled/pr-7-Sessions"],
		]);
		expect(runs.length - before).toBe(2);
		expect(
			(await options.host.records.listResources("shop"))
				.filter((instance) => instanceStage(instance) === "pr-7")
				.map((instance) => instance.name),
		).toEqual(["Sessions", "Shop"]);
	});
});

describe("what a preview shares, and removing what it shares", () => {
	const aws: Provider = {
		name: "aws",
		supports: ["database", "runtime", "webApp"],
		realize: () => ({}),
	};
	const keyless: Provider = { name: "neon", supports: ["database"] };
	const prod = { kind: "environment", name: "prod" } as const;
	const pr7 = { kind: "preview", name: "pr-7", environment: "prod" } as const;
	const settings = (rules: Record<string, "fork" | "fresh" | "share">) => ({
		environments: {
			prod: {
				provider: aws,
				previews: { data: "fork" as const, databases: rules },
			},
		},
	});
	const previewRecord = {
		name: "pr-7",
		environment: "prod",
		origin: "pr" as const,
		number: 7,
		createdAt: "2026-11-17T00:00:00.000Z",
		expiresAt: "2026-11-24T00:00:00.000Z",
		resources: [],
	};

	async function seeded(names: readonly string[]) {
		const options = base();
		const { runner, runs } = fakeRunner();
		for (const name of names)
			await provisionResource({ ...options, target: prod, name, spec, runner });
		await options.host.records.putPreview("shop", previewRecord);
		const deploy = (
			rules: Record<string, "fork" | "fresh" | "share">,
			declared: readonly string[],
		) =>
			bindDatabases({
				root,
				host: options.host,
				project: "shop",
				scope: scopeFor(settings(rules), pr7),
				declared,
				runner,
				materialize: async () => keyless,
			});
		/** What a successful deploy records: each database with the instance that answered it. */
		const record = async (
			stage: string,
			bound: readonly {
				declared: string;
				resource: string;
				answeredBy: unknown;
			}[],
		) =>
			putStoredReceipt(
				options.host.records,
				"shop",
				receipt(
					stage,
					bound.map((entry) => ({
						name: entry.declared,
						resource: entry.resource,
						instance: entry.answeredBy as ResourceInstanceRef,
					})),
					stage === pr7.name ? pr7 : { kind: "environment", name: stage },
				),
			);
		return { options, runner, runs, deploy, record };
	}

	it("keeps each decision on the preview's record and does not re-decide it when the base's settings change", async () => {
		const { options, runs, deploy } = await seeded(["Shop", "Analytics"]);
		const first = await deploy({ Analytics: "share" }, ["Shop", "Analytics"]);
		expect(first.map((entry) => entry.answeredBy.owner)).toEqual([pr7, prod]);
		expect(
			(await options.host.records.getPreview("shop", "pr-7"))?.resources,
		).toEqual([
			{
				kind: "database",
				name: "Analytics",
				use: "share",
				instance: { kind: "database", name: "Analytics", owner: prod },
			},
			{ kind: "database", name: "Shop", use: "own", data: "fork" },
		]);
		const made = runs.length;
		// The base's rules are reversed; this preview keeps what it decided.
		const again = await deploy({ Shop: "share", Analytics: "fork" }, [
			"Shop",
			"Analytics",
		]);
		expect(again.map((entry) => entry.answeredBy.owner)).toEqual([pr7, prod]);
		expect(runs.length).toBe(made);
	});

	it("never creates an instance for a resource it shares, even when the base's access is missing", async () => {
		const { removeAccessOf } = await import("telos/platform");
		const { options, runs, deploy } = await seeded(["Analytics"]);
		const analytics = await options.host.records.getResource(
			"shop",
			"prod",
			"database",
			"Analytics",
		);
		if (!analytics) throw new Error("prod/Analytics was not seeded");
		await removeAccessOf(options.host, "shop", analytics);
		const made = runs.length;
		await expect(deploy({ Analytics: "share" }, ["Analytics"])).rejects.toThrow(
			/database Analytics: the workspace holds no sealed access \(connection URL\) for it/u,
		);
		expect(runs.length).toBe(made);
		expect(
			await options.host.records.getResource(
				"shop",
				"pr-7",
				"database",
				"Analytics",
			),
		).toBeUndefined();
	});

	it("refuses to remove an instance a preview shares, though its own environment no longer uses it", async () => {
		const { options, runner, deploy, record } = await seeded([
			"Shop",
			"Analytics",
		]);
		const remove = () =>
			destroyResource({ ...options, target: prod, name: "Analytics", runner });
		// Recorded to share it before any deploy of the preview succeeded.
		await deploy({ Analytics: "share" }, ["Analytics"]).catch(() => undefined);
		await expect(remove()).rejects.toThrow(
			/shared with preview pr-7 of prod, which is recorded to use it/u,
		);
		// The preview deploys, sharing prod/Analytics; prod deploys again without it.
		await record(
			"pr-7",
			await deploy({ Analytics: "share" }, ["Shop", "Analytics"]),
		);
		await putStoredReceipt(options.host.records, "shop", receipt("prod", []));
		await expect(remove()).rejects.toThrow(
			/Analytics in prod is shared with preview pr-7 of prod \(as Analytics\), whose deployed application uses it/u,
		);
		expect(
			await options.host.records.getResource(
				"shop",
				"prod",
				"database",
				"Analytics",
			),
		).toMatchObject({ status: "ready" });
		// Once the preview is gone (its receipt and record), the instance can go.
		await options.host.records.deleteReceipt("shop", "pr-7");
		await options.host.records.deletePreview("shop", "pr-7");
		await remove();
		expect(
			await options.host.records.getResource(
				"shop",
				"prod",
				"database",
				"Analytics",
			),
		).toBeUndefined();
	});
});

describe("an external database", () => {
	const aws: Provider = {
		name: "aws",
		supports: ["database", "runtime", "webApp"],
		realize: () => ({}),
	};
	const url = "postgres://app:secret@db.example.test:5432/billing";

	it("is recorded ready with its access sealed, and nothing is created", async () => {
		const { adoptExternalResource } = await import("telos/platform");
		const options = base();
		const adopted = await adoptExternalResource(
			options.host,
			"shop",
			{
				kind: "database",
				name: "Billing",
				owner: dev,
				access: { url },
			},
			options.now(),
		);
		expect(adopted).toMatchObject({
			provider: { external: {} },
			status: "ready",
			details: { host: "db.example.test" },
		});
		expect(JSON.stringify(adopted)).not.toContain("secret");
		const { bound } = await resolveDatabases({
			host: options.host,
			project: "shop",
			target: dev,
			declared: ["Billing"],
		});
		expect(bound[0]?.access).toEqual({ url });
		await expect(
			adoptExternalResource(options.host, "shop", {
				kind: "database",
				name: "Other",
				owner: dev,
				access: { url: "https://db.example.test/billing" },
			}),
		).rejects.toThrow(/must start with postgres/u);
	});

	it("cannot replace a database Telos created, and is never provisioned", async () => {
		const { adoptExternalResource } = await import("telos/platform");
		const options = base();
		const { runner } = fakeRunner();
		await provisionResource({
			...options,
			target: { kind: "environment", name: "dev" },
			name: "Shop",
			spec,
			runner,
		});
		await expect(
			adoptExternalResource(options.host, "shop", {
				kind: "database",
				name: "Shop",
				owner: dev,
				access: { url },
			}),
		).rejects.toThrow(/was created by Telos/u);
		await expect(
			provisionResource({
				...options,
				target: { kind: "environment", name: "dev" },
				name: "Billing",
				spec: { external: {} },
				provider: { name: "external", supports: ["database"] },
				runner,
			}),
		).rejects.toThrow(/is an external database; Telos records its access/u);
	});

	it("is forgotten without any teardown, and a preview always shares it", async () => {
		const { adoptExternalResource } = await import("telos/platform");
		const options = base();
		const { runner, runs } = fakeRunner();
		await adoptExternalResource(options.host, "shop", {
			kind: "database",
			name: "Billing",
			owner: dev,
			access: { url },
		});
		const [bound] = await bindDatabases({
			root,
			host: options.host,
			// The environment says fork; a database Telos does not run cannot be forked.
			scope: scopeFor(
				{
					environments: { dev: { provider: aws, previews: { data: "fork" } } },
				},
				{ kind: "preview", name: "pr-7", environment: "dev" },
			),
			project: "shop",
			declared: ["Billing"],
			runner,
			materialize: async () => {
				throw new Error("not called");
			},
		});
		expect(bound?.instance.owner).toEqual(dev);
		expect(bound?.access).toEqual({ url });
		// Only an instance Telos made is destroyed; this one is forgotten.
		await expect(
			destroyResource({
				...options,
				target: dev,
				name: "Billing",
				provider: { name: "external", supports: ["database"] },
				runner,
			}),
		).rejects.toThrow(/is an external database/u);
		const forgotten = await forgetResource({
			host: options.host,
			project: "shop",
			target: dev,
			kind: "database",
			name: "Billing",
		});
		expect(forgotten.source).toBe("external");
		expect(runs).toEqual([]);
		expect(await options.host.records.listResources("shop")).toEqual([]);
	});
});

describe("failureSummary", () => {
	it("keeps the lines that say why a run failed, not the command or its whole output", async () => {
		const { failureSummary } = await import("./resources.ts");
		const pulumi = [
			"code: -2",
			" stdout: ",
			" stderr: Command failed with exit code 1: /root/.telos/tools/pulumi/3.262.0/bin/pulumi up --yes --skip-preview --stack main.database.Ledger",
			"Updating (main.database.Ledger):",
			" +  pulumi:pulumi:Stack linked-main.database.Ledger creating (0s)",
			"    error: pulumi:providers:aws resource 'linked-main-aws-database-ledger' has a problem: unable to validate AWS credentials.",
			"    Error: operation error STS: AssumeRole, https response error StatusCode: 403, api error AccessDenied: not authorized to perform: sts:AssumeRole",
			"    error: pulumi:providers:aws resource 'linked-main-aws-database-ledger' has a problem: unable to validate AWS credentials.",
			"error: update failed",
		].join("\n");
		expect(failureSummary(new Error(pulumi))).toBe(
			"pulumi:providers:aws resource 'linked-main-aws-database-ledger' has a problem: unable to validate AWS credentials. operation error STS: AssumeRole, https response error StatusCode: 403, api error AccessDenied: not authorized to perform: sts:AssumeRole",
		);
		expect(failureSummary(new Error("quota exceeded"))).toBe("quota exceeded");
		expect(failureSummary("x".repeat(900))).toHaveLength(601);
	});
});

/** A host whose first `parties` reads of an instance wait for each other, so each claim is made from the same record. */
function racingHost(host: Host, parties = 2): Host {
	const waiting: (() => void)[] = [];
	let arrived = 0;
	return {
		...host,
		records: {
			...host.records,
			getResource: async (...args) => {
				const record = await host.records.getResource(...args);
				if (arrived < parties) {
					arrived++;
					await new Promise<void>((resolve) => {
						waiting.push(resolve);
						if (waiting.length === parties)
							for (const release of waiting) release();
					});
				}
				return record;
			},
		},
	};
}

describe("claiming an instance", () => {
	it("lets one of two provisions that read the same record go ahead, and refuses the other before anything is made", async () => {
		const options = base();
		const { runner, runs } = fakeRunner();
		const host = racingHost(options.host);
		const results = await Promise.allSettled(
			[0, 1].map(() =>
				provisionResource({
					...options,
					host,
					target: dev,
					name: "Shop",
					spec,
					runner,
				}),
			),
		);
		expect(results.map((result) => result.status).sort()).toEqual([
			"fulfilled",
			"rejected",
		]);
		const lost = results.find((result) => result.status === "rejected");
		expect(String((lost as PromiseRejectedResult).reason)).toMatch(
			/database Shop in dev changed while this was starting: it is being worked on elsewhere/u,
		);
		expect(runs.filter((entry) => entry.action === "up")).toHaveLength(1);
		expect(
			(await options.host.records.listResources("shop")).map(
				(instance) => instance.status,
			),
		).toEqual(["ready"]);
	});

	it("lets one of a provision and a removal that read the same record go ahead", async () => {
		// Each write is stamped with its own time, as it would be.
		let tick = 0;
		const options = {
			...base(),
			now: () => new Date(Date.UTC(2026, 10, 17, 0, 0, tick++)),
		};
		const { runner, runs } = fakeRunner();
		await provisionResource({
			...options,
			target: dev,
			name: "Shop",
			spec,
			runner,
		});
		const host = racingHost(options.host);
		const results = await Promise.allSettled([
			provisionResource({
				...options,
				host,
				target: dev,
				name: "Shop",
				spec,
				runner,
			}),
			destroyResource({ ...options, host, target: dev, name: "Shop", runner }),
		]);
		expect(
			results.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		const lost = results.find((result) => result.status === "rejected");
		expect(String((lost as PromiseRejectedResult).reason)).toMatch(
			/being worked on elsewhere/u,
		);
		// The loser started nothing: one creation before the race, and one piece of work in it.
		expect(runs).toHaveLength(2);
	});

	it("refuses a removal whose record changed after it was read", async () => {
		const options = base();
		const { runner } = fakeRunner();
		const ready = await provisionResource({
			...options,
			target: dev,
			name: "Shop",
			spec,
			runner,
		});
		expect(
			await options.host.records.deleteResourceIfUnchanged("shop", {
				...ready,
				updatedAt: "2026-11-18T00:00:00.000Z",
			}),
		).toBe(false);
		expect(
			await options.host.records.putResourceIfUnchanged(
				"shop",
				ready,
				undefined,
			),
		).toBe(false);
		expect(
			await options.host.records.deleteResourceIfUnchanged("shop", ready),
		).toBe(true);
		expect(await options.host.records.listResources("shop")).toEqual([]);
	});
});

describe("what a fork is made from", () => {
	async function withDev() {
		const options = base();
		const { runner } = fakeRunner();
		await provisionResource({
			...options,
			target: dev,
			name: "Shop",
			spec,
			runner,
		});
		return { options, runner };
	}
	const staging = { kind: "environment", name: "staging" } as const;

	it("refuses an instance itself, one that is not there or not ready, and for a preview anything but its base's", async () => {
		const { options, runner } = await withDev();
		const attempt = (target: Target, from: string): Promise<ResourceRecord> =>
			provisionResource({
				...options,
				target,
				name: "Shop",
				spec,
				forkOf: forkOf(from),
				runner,
			});
		await expect(attempt(dev, "dev")).rejects.toThrow(
			/database Shop in dev cannot be forked from itself/u,
		);
		await expect(attempt(staging, "prod")).rejects.toThrow(
			/cannot be forked from prod: it has no ready instance there/u,
		);
		await attempt(staging, "dev");
		await expect(
			attempt({ kind: "preview", name: "pr-7", environment: "dev" }, "staging"),
		).rejects.toThrow(/can only be forked from dev, its base, not staging/u);
		expect(
			(await options.host.records.listResources("shop")).map(instanceStage),
		).toEqual(["dev", "staging"]);
	});

	it("refuses a source filed under a preview's name", async () => {
		const { options, runner } = await withDev();
		await provisionResource({
			...options,
			target: { kind: "preview", name: "pr-7", environment: "dev" },
			name: "Shop",
			spec,
			runner,
		});
		await expect(
			provisionResource({
				...options,
				target: staging,
				name: "Shop",
				spec,
				forkOf: forkOf("pr-7"),
				runner,
			}),
		).rejects.toThrow(
			/cannot be forked from pr-7: that is preview pr-7 of dev, and only an environment's instance is forked from/u,
		);
		expect(
			(await options.host.records.listResources("shop")).map(instanceStage),
		).toEqual(["dev", "pr-7"]);
	});
});

describe("an instance's lineage", () => {
	const staging = { kind: "environment", name: "staging" } as const;
	const prod = { kind: "environment", name: "prod" } as const;
	const pr7 = { kind: "preview", name: "pr-7", environment: "dev" } as const;

	/** dev, staging, and prod, each empty, and a fork of prod in qa. */
	async function withForkOfProd() {
		const options = base();
		const { runner, runs } = fakeRunner();
		for (const target of [dev, staging, prod])
			await provisionResource({
				...options,
				target,
				name: "Shop",
				spec,
				runner,
			});
		const qa = { kind: "environment", name: "qa" } as const;
		await provisionResource({
			...options,
			target: qa,
			name: "Shop",
			spec,
			forkOf: forkOf("prod"),
			runner,
		});
		return { options, runner, runs, qa };
	}
	const stored = async (options: ReturnType<typeof base>, stage: string) =>
		options.host.records.getResource("shop", stage, "database", "Shop");

	it("keeps the recorded source when none is given, accepts the same one, and passes what the source is", async () => {
		const { options, runner, runs, qa } = await withForkOfProd();
		const kept = await provisionResource({
			...options,
			target: qa,
			name: "Shop",
			spec,
			runner,
		});
		expect(kept.forkOf).toEqual(forkOf("prod"));
		const same = await provisionResource({
			...options,
			target: qa,
			name: "Shop",
			spec,
			forkOf: forkOf("prod"),
			runner,
		});
		expect(same.forkOf).toEqual(forkOf("prod"));
		// Each re-provision is handed the source, and what it recorded of itself, so its provider never copies again.
		expect(runs.at(-1)?.run.base?.forkOf).toBeUndefined();
		expect(runs.at(-1)?.run.instance.details).toEqual({
			"project.shop": "project-qa-Shop",
		});
	});

	it("refuses another source, or a source for an instance that started empty, before claiming it or doing any work", async () => {
		const { options, runner, runs, qa } = await withForkOfProd();
		const before = await stored(options, "qa");
		const started = runs.length;
		await expect(
			provisionResource({
				...options,
				target: qa,
				name: "Shop",
				spec,
				forkOf: forkOf("staging"),
				runner,
			}),
		).rejects.toThrow(
			"database Shop in qa was forked from prod, and where an instance's data came from cannot change. To fork it from staging, delete it (telos resource destroy database Shop --env qa) and create it again.",
		);
		await expect(
			provisionResource({
				...options,
				target: staging,
				name: "Shop",
				spec,
				forkOf: forkOf("dev"),
				runner,
			}),
		).rejects.toThrow(
			"database Shop in staging started empty, and where an instance's data came from cannot change.",
		);
		// Nothing was claimed or run, and the record still says prod.
		expect(runs.length).toBe(started);
		expect(await stored(options, "qa")).toEqual(before);
		expect((await stored(options, "staging"))?.forkOf).toBeUndefined();
		expect(
			await instanceDeletionProblems(options.host, "shop", {
				kind: "database",
				name: "Shop",
				owner: prod,
			}),
		).toEqual([
			"database Shop in prod is the base of the fork(s) in qa. Remove those first.",
		]);
	});

	it("keeps the original source, and its source's protection, when a re-provision fails", async () => {
		const { options, qa } = await withForkOfProd();
		await expect(
			provisionResource({
				...options,
				target: qa,
				name: "Shop",
				spec,
				runner: fakeRunner("Neon is down").runner,
			}),
		).rejects.toThrow("Neon is down");
		expect(await stored(options, "qa")).toMatchObject({
			status: "failed",
			during: "provision",
			forkOf: forkOf("prod"),
		});
		expect(
			await instanceDeletionProblems(options.host, "shop", {
				kind: "database",
				name: "Shop",
				owner: prod,
			}),
		).toEqual([
			"database Shop in prod is the base of the fork(s) in qa. Remove those first.",
		]);
	});

	it("records no source on a provider that cannot fork, which starts the instance empty", async () => {
		const options = base();
		const { runner, runs } = fakeRunner();
		const aws = { aws: { region: "us-east-2" } };
		const rds: Provider = { name: "aws", supports: ["database"] };
		await provisionResource({
			...options,
			target: dev,
			name: "Shop",
			spec: aws,
			provider: rds,
			runner,
		});
		const logged: string[] = [];
		const preview = await provisionResource({
			...options,
			target: pr7,
			name: "Shop",
			spec: aws,
			provider: rds,
			forkOf: forkOf("dev"),
			runner,
			log: (line) => logged.push(line),
		});
		expect(preview.forkOf).toBeUndefined();
		expect(runs.at(-1)?.run.base).toBeUndefined();
		expect(logged).toContain(
			"database Shop: aws cannot fork a database, so it starts empty and is not recorded as a fork of dev.",
		);
		// Asked again with the same source, as a preview's retried deploy asks, it is not a change of lineage.
		const again = await provisionResource({
			...options,
			target: pr7,
			name: "Shop",
			spec: aws,
			provider: rds,
			forkOf: forkOf("dev"),
			runner,
		});
		expect(again.status).toBe("ready");
		// dev holds no copy, so nothing protects it.
		expect(
			await instanceDeletionProblems(options.host, "shop", {
				kind: "database",
				name: "Shop",
				owner: dev,
			}),
		).toEqual([]);
	});
});

describe("recording and forgetting an external database against a change in between", () => {
	const url = "postgres://app:secret@db.example.test:5432/billing";
	const billing = { kind: "database", name: "Billing", owner: dev } as const;

	it("lets one of an external recording and a create of the same name go ahead, sealing nothing for the loser", async () => {
		const { adoptExternalResource } = await import("telos/platform");
		const options = base();
		const { runner } = fakeRunner();
		const host = racingHost(options.host);
		const results = await Promise.allSettled([
			adoptExternalResource(
				host,
				"shop",
				{ ...billing, access: { url } },
				options.now(),
				"new",
			),
			provisionResource({
				...options,
				host,
				target: dev,
				name: "Billing",
				spec,
				runner,
			}),
		]);
		expect(
			results.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		const [record] = await options.host.records.listResources("shop");
		const connection = await readResourceAccess(options.host, "shop", billing);
		// Whichever won, the record and the connection are the same database's.
		if (record?.provider.external) expect(connection?.url).toBe(url);
		else expect(connection?.url).toBe("postgres://pooled/dev-Billing");
	});

	it("forgets nothing when the record changed after it was checked", async () => {
		const { adoptExternalResource, externalRecord, forgetExternalResource } =
			await import("telos/platform");
		const options = base();
		await adoptExternalResource(
			options.host,
			"shop",
			{ ...billing, access: { url } },
			options.now(),
		);
		const host = racingHost(options.host);
		const results = await Promise.allSettled([
			externalRecord(host, "shop", billing).then((record) =>
				forgetExternalResource(host, "shop", record),
			),
			adoptExternalResource(
				host,
				"shop",
				{
					...billing,
					access: { url: "postgres://app:new@db2.example.test/billing" },
				},
				new Date("2026-11-18T00:00:00.000Z"),
				"existing",
			),
		]);
		expect(
			results.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		const lost = results.find((result) => result.status === "rejected");
		expect(String((lost as PromiseRejectedResult).reason)).toMatch(
			/being worked on elsewhere/u,
		);
		const records = await options.host.records.listResources("shop");
		const connection = await readResourceAccess(options.host, "shop", billing);
		// Either it is forgotten with its access, or recorded with the new one.
		if (records.length === 0) expect(connection).toBeUndefined();
		else expect(connection?.url).toMatch(/db2\.example\.test/u);
	});
});
