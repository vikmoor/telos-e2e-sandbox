import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	accessDrift,
	type Provider,
	type ResourceInstanceRef,
	type TelosConfig,
	unresolvedAttempt,
	unresolvedAttemptProblem,
} from "telos/platform";
import { withFixtures } from "telos/platform/fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	deployStage,
	destroyStage,
	localHost as hostAt,
	instanceDeletionProblems,
	provisionResource,
	type ResourceRunner,
} from "./index.ts";

const dev = { kind: "environment", name: "dev" } as const;
const ref = (name: string): ResourceInstanceRef => ({
	kind: "database",
	name,
	owner: dev,
});

/** A provider whose stage Pulumi realizes: what makes a deploy hand the application resource instances. */
const aws: Provider = {
	name: "aws",
	supports: ["runtime", "webApp"],
	realize: () => ({}),
};
const neon: Provider = { name: "neon", supports: ["database"] };
const runner: ResourceRunner = {
	up: async (run) => ({
		access: { url: `postgres://h/${run.instance.name}` },
		details: {},
	}),
	destroy: async () => undefined,
};

const catalog = {
	application: "shop",
	fingerprint: "fp",
	routes: [],
	secrets: [],
} as never;
const build = {
	version: 1,
	application: "shop",
	catalogFingerprint: "fp",
	runtimes: [{ name: "application", modules: [], entry: "x.js", sha256: "0" }],
	databases: [{ name: "Shop", migrations: "m" }],
	webApps: [],
} as never;

let root: string;
let host: ReturnType<typeof withFixtures<ReturnType<typeof hostAt>>>;

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "telos-footprint-"));
	mkdirSync(join(root, ".telos", "gen"), { recursive: true });
	writeFileSync(
		join(root, ".telos", "gen", "manifest.json"),
		JSON.stringify({ app: { name: "shop" } }),
	);
	host = withFixtures(hostAt(root));
	for (const name of ["A", "B"])
		await provisionResource({
			root,
			host,
			project: "shop",
			target: dev,
			kind: "database",
			name,
			spec: { neon: {} },
			provider: neon,
			readSecret: async () => undefined,
			runner,
		});
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

/** Dev with its declared database Shop bound to `resource`. */
const boundTo = (resource: string): TelosConfig => ({
	host,
	environments: {
		dev: { provider: aws, bindings: { databases: { Shop: resource } } },
	},
});

/** Deploy dev with Shop bound to `resource`; `up` stands in for applying its stack. */
const deploy = (resource: string, up: () => Promise<unknown>, runId?: string) =>
	deployStage({
		root,
		stage: "dev",
		target: dev,
		catalog,
		build,
		buildDirectory: root,
		config: boundTo(resource),
		...(runId
			? {
					execution: {
						runId,
						commit: "c0ffee",
						documentRevision: "doc",
					},
				}
			: {}),
		openStack: async () => ({ up: up as never }),
	});

const applied = async () => ({ outputs: {} });

/**
 * The host, but a later deploy of dev (run-3) completes right after
 * `attempt` writes its footprint: a build that outlived its run, between
 * preparing and applying.
 */
const overtaken = (attempt: string): typeof host => ({
	...host,
	records: {
		...host.records,
		putFootprint: async (project, footprint) => {
			await host.records.putFootprint(project, footprint);
			if (footprint.attempt === attempt) await deploy("A", applied, "run-3");
		},
	},
});
const failsAfterApplying = async () => {
	throw new Error("the stack applied part of the update, then failed");
};

describe("a deploy's footprint", () => {
	it("never publishes its receipt over a newer deploy's: one that outlived it is superseded", async () => {
		await deploy("A", applied, "run-1");
		// Its build outlives it: a newer deploy completes while it is still applying.
		await expect(
			deploy(
				"B",
				async () => {
					await deploy("A", applied, "run-3");
					return { outputs: {} };
				},
				"run-2",
			),
		).rejects.toThrow(/Superseded/u);
		const receipt = await host.records.getReceipt("shop", "dev");
		expect(receipt).toMatchObject({ runId: "run-3" });
		// Its program was applied last: its footprint, written again after that receipt, says so.
		const footprints = await host.records.listFootprints("shop");
		expect(unresolvedAttempt(dev, footprints, receipt)).toMatchObject({
			attempt: "run-2",
			instances: [ref("B")],
		});
		expect(await instanceDeletionProblems(host, "shop", ref("B"))).not.toEqual(
			[],
		);
		// A deploy that completes resolves it.
		await deploy("A", applied, "run-4");
		expect(await host.records.listFootprints("shop")).toEqual([]);
	});

	it("stops before applying when a later deploy completed since it began", async () => {
		await deploy("A", applied, "run-1");
		let opened = false;
		await expect(
			deployStage({
				root,
				stage: "dev",
				target: dev,
				catalog,
				build,
				buildDirectory: root,
				config: { ...boundTo("B"), host: overtaken("run-2") },
				execution: {
					runId: "run-2",
					commit: "c0ffee",
					documentRevision: "doc",
				},
				openStack: async () => {
					opened = true;
					return { up: applied as never };
				},
			}),
		).rejects.toThrow(
			/a later deploy or removal of dev completed since this deploy \(run-2\) began, so this deploy changed nothing/u,
		);
		expect(opened).toBe(false);
		expect(await host.records.getReceipt("shop", "dev")).toMatchObject({
			runId: "run-3",
		});
		expect(await host.records.listFootprints("shop")).toEqual([]);
	});

	it("protects the instance a deploy that did not complete handed over, after a deploy that completed used another", async () => {
		await deploy("A", applied);
		expect(await host.records.listFootprints("shop")).toEqual([]);
		// Bound to B; the infrastructure is (partly) applied, the receipt is never written.
		await expect(deploy("B", failsAfterApplying, "run-2")).rejects.toThrow(
			/applied part/u,
		);
		const receipt = await host.records.getReceipt("shop", "dev");
		expect(receipt?.databases[0]?.instance).toEqual(ref("A"));
		const [footprint] = await host.records.listFootprints("shop");
		expect(footprint).toMatchObject({
			target: dev,
			attempt: "run-2",
			instances: [ref("B")],
		});
		// B may be what runs there now: removing it is refused, with what to do.
		const problems = await instanceDeletionProblems(host, "shop", ref("B"));
		expect(problems).toEqual([
			expect.stringMatching(
				/database B in dev may be used by what runs in dev: a deploy of dev \(run-2, started .+\) that was to use it did not complete.+Deploy dev again successfully, or remove it, first\./u,
			),
		]);
		// A stays protected by the receipt, as it always was.
		expect(await instanceDeletionProblems(host, "shop", ref("A"))).toHaveLength(
			1,
		);
		// And what runs there is uncertain.
		expect(
			unresolvedAttempt(
				dev,
				await host.records.listFootprints("shop"),
				receipt,
			),
		).toMatchObject({ attempt: "run-2" });
	});

	it("is resolved by a later deploy that completes: what it no longer uses is released", async () => {
		await deploy("A", applied);
		await expect(deploy("B", failsAfterApplying)).rejects.toThrow();
		expect(await instanceDeletionProblems(host, "shop", ref("B"))).toHaveLength(
			1,
		);
		await deploy("A", applied);
		expect(await host.records.listFootprints("shop")).toEqual([]);
		expect(await instanceDeletionProblems(host, "shop", ref("B"))).toEqual([]);
		expect(
			unresolvedAttempt(
				dev,
				await host.records.listFootprints("shop"),
				await host.records.getReceipt("shop", "dev"),
			),
		).toBeUndefined();
	});

	it("is kept when the process stops after writing it, and protects with nothing else on record", async () => {
		// Interrupted: the footprint was written, then nothing else (no receipt, no failure recorded).
		await host.records.putFootprint("shop", {
			target: dev,
			attempt: "cut-short",
			instances: [ref("B")],
			at: "2026-11-17T10:00:00.000Z",
		});
		expect(await instanceDeletionProblems(host, "shop", ref("B"))).toEqual([
			expect.stringMatching(/did not complete/u),
		]);
		expect(await instanceDeletionProblems(host, "shop", ref("A"))).toEqual([]);
		expect(
			unresolvedAttempt(
				dev,
				await host.records.listFootprints("shop"),
				undefined,
			),
		).toMatchObject({ attempt: "cut-short" });
		// Removing what owns it does not count its own attempt.
		expect(
			await instanceDeletionProblems(host, "shop", ref("B"), { with: dev }),
		).toEqual([]);
	});

	it("does not count once the receipt of a later deploy is on record, though its removal was cut short", async () => {
		await deploy("A", applied);
		await host.records.putFootprint("shop", {
			target: dev,
			attempt: "earlier",
			instances: [ref("B")],
			at: "2000-01-01T00:00:00.000Z",
		});
		expect(await instanceDeletionProblems(host, "shop", ref("B"))).toEqual([]);
	});

	it("is cleared by a completed teardown of its target, even one with no receipt", async () => {
		// A stage realized whole by its provider: what a teardown with nothing to tear down looks like.
		const whole: Provider = {
			name: "local",
			supports: ["database", "runtime", "webApp"],
			deploy: async () => {
				throw new Error("not deployed here");
			},
			destroy: async () => undefined,
		};
		await host.records.putFootprint("shop", {
			target: dev,
			attempt: "failed",
			instances: [ref("B")],
			at: "2026-11-17T10:00:00.000Z",
		});
		await destroyStage({
			root,
			stage: "dev",
			target: dev,
			config: { host, environments: { dev: { provider: whole } } },
		});
		expect(await host.records.listFootprints("shop")).toEqual([]);
		expect(await instanceDeletionProblems(host, "shop", ref("B"))).toEqual([]);
	});

	it("is not written by a provider that realizes the whole stage", async () => {
		const whole: Provider = {
			name: "local",
			supports: ["database", "runtime", "webApp"],
			deploy: async () => {
				throw new Error("failed");
			},
		};
		await expect(
			deployStage({
				root,
				stage: "dev",
				target: dev,
				catalog,
				build,
				buildDirectory: root,
				config: { host, environments: { dev: { provider: whole } } },
			}),
		).rejects.toThrow(/failed/u);
		expect(await host.records.listFootprints("shop")).toEqual([]);
	});
});

describe("a removal's footprint", () => {
	it("keeps what the target used protected and its live state uncertain when the removal does not complete", async () => {
		await deploy("A", applied, "run-1");
		await expect(
			destroyStage({
				root,
				stage: "dev",
				target: dev,
				config: boundTo("A"),
				openStack: async () => ({
					destroy: async () => {
						throw new Error("the teardown stopped part way");
					},
					workspace: { removeStack: async () => undefined } as never,
				}),
			}),
		).rejects.toThrow(/part way/u);
		const receipt = await host.records.getReceipt("shop", "dev");
		const footprints = await host.records.listFootprints("shop");
		expect(footprints).toEqual([
			expect.objectContaining({
				target: dev,
				instances: [ref("A")],
				removal: true,
			}),
		]);
		expect(unresolvedAttempt(dev, footprints, receipt)).toMatchObject({
			removal: true,
		});
		expect(unresolvedAttemptProblem(footprints[0] as never)).toMatch(
			/A removal of dev .+ did not complete/u,
		);
		// A deploy of the target that completes resolves it.
		await deploy("A", applied, "run-2");
		expect(await host.records.listFootprints("shop")).toEqual([]);
	});
	it("leaves what runs there uncertain when a deploy completed while it tore down", async () => {
		await deploy("A", applied, "run-1");
		await expect(
			destroyStage({
				root,
				stage: "dev",
				target: dev,
				attempt: "removal-1",
				config: boundTo("A"),
				openStack: async () =>
					({
						// A deploy completes after this removal's check, while it tears down.
						destroy: () => deploy("A", applied, "run-2"),
						workspace: { removeStack: async () => undefined },
					}) as never,
			}),
		).rejects.toThrow(/Superseded: dev has a newer receipt/u);
		const receipt = await host.records.getReceipt("shop", "dev");
		expect(receipt).toMatchObject({ runId: "run-2" });
		expect(
			unresolvedAttempt(
				dev,
				await host.records.listFootprints("shop"),
				receipt,
			),
		).toMatchObject({ attempt: "removal-1", removal: true });
	});

	it("stops before tearing down when a later deploy completed since it began", async () => {
		await deploy("A", applied, "run-1");
		let opened = false;
		await expect(
			destroyStage({
				root,
				stage: "dev",
				target: dev,
				attempt: "removal-1",
				config: { ...boundTo("A"), host: overtaken("removal-1") },
				openStack: async () => {
					opened = true;
					return {
						destroy: async () => undefined,
						workspace: { removeStack: async () => undefined } as never,
					} as never;
				},
			}),
		).rejects.toThrow(
			/a later deploy or removal of dev completed since this removal \(removal-1\) began, so this removal changed nothing/u,
		);
		expect(opened).toBe(false);
		expect(await host.records.getReceipt("shop", "dev")).toMatchObject({
			runId: "run-3",
		});
		expect(await host.records.listFootprints("shop")).toEqual([]);
	});
});

describe("a preview left with only a footprint", () => {
	const pr1 = { kind: "preview", name: "pr-1", environment: "dev" } as const;
	/** Dev with previews that share its A; each test gives the host. */
	const previews: Omit<TelosConfig, "host"> = {
		environments: {
			dev: {
				provider: aws,
				bindings: { databases: { Shop: "A" } },
				previews: { ttl: "2d", databases: { A: "share" } },
			},
		},
	};
	/** A stack whose teardown is recorded in `destroyed`. */
	const destroyed: string[] = [];
	const stack = async () =>
		({
			destroy: async () => {
				destroyed.push("pr-1");
			},
			workspace: { removeStack: async () => undefined },
		}) as never;
	beforeEach(() => {
		destroyed.length = 0;
	});
	/** Deploy pr-1 of dev; `up` stands in for applying its stack. */
	const deployPreview = (
		up: () => Promise<unknown>,
		runId: string,
		on: typeof host = host,
	) =>
		deployStage({
			root,
			stage: "pr-1",
			target: pr1,
			catalog,
			build,
			buildDirectory: root,
			config: { ...previews, host: on },
			execution: { runId, commit: "c0ffee", documentRevision: "doc" },
			openStack: async () => ({ up: up as never }),
		});
	const remove = (on: typeof host = host) =>
		destroyStage({
			root,
			stage: "pr-1",
			target: pr1,
			config: { ...previews, host: on },
			openStack: stack,
		});

	it("stays outstanding when a deploy applies after its preview was removed, until a removal tears it down", async () => {
		await deployPreview(applied, "run-1");
		// run-2 passed its checks and stalls; its run is marked failed, and a removal of pr-1
		// completes meanwhile. Then run-2 applies, and cannot publish its receipt.
		await expect(
			deployPreview(async () => {
				await remove();
				return { outputs: {} };
			}, "run-2"),
		).rejects.toThrow(/Superseded: pr-1/u);
		expect(destroyed).toEqual(["pr-1"]);
		expect(await host.records.getPreview("shop", "pr-1")).toBeUndefined();
		expect(await host.records.getReceipt("shop", "pr-1")).toBeUndefined();
		// What run-2 applied may be running: its footprint stays, and the base's instance is kept.
		expect(await host.records.listFootprints("shop")).toEqual([
			expect.objectContaining({ target: pr1, attempt: "run-2" }),
		]);
		expect(await instanceDeletionProblems(host, "shop", ref("A"))).not.toEqual(
			[],
		);
		// A removal finds pr-1 there, tears its stack down, and only then retires the footprint.
		await remove();
		expect(destroyed).toEqual(["pr-1", "pr-1"]);
		expect(await host.records.listFootprints("shop")).toEqual([]);
		expect(await instanceDeletionProblems(host, "shop", ref("A"))).toEqual([]);
	});

	it("is resolved by a deploy whose receipt is published, though its record cannot be renewed", async () => {
		// Writing the record as deployed fails; writing it before the deploy does not.
		const unrenewable: typeof host = {
			...host,
			records: {
				...host.records,
				putPreviewIfUnchanged: async (project, next, previous) => {
					if (next.deployedAt) throw new Error("storage unavailable");
					return host.records.putPreviewIfUnchanged(project, next, previous);
				},
			},
		};
		await deployPreview(applied, "run-1", unrenewable);
		expect(await host.records.getReceipt("shop", "pr-1")).toMatchObject({
			runId: "run-1",
		});
		expect(await host.records.listFootprints("shop")).toEqual([]);
		expect(
			(await host.records.getPreview("shop", "pr-1"))?.deployedAt,
		).toBeUndefined();
	});

	it("is kept when a removal cannot retire it, and the next removal tears down and clears it", async () => {
		await deployPreview(applied, "run-1");
		// The removal tears down and forgets the record and receipt, but its footprint cannot be removed.
		const failing: typeof host = {
			...host,
			records: {
				...host.records,
				deleteFootprint: async () => {
					throw new Error("storage unavailable");
				},
			},
		};
		await expect(remove(failing)).rejects.toThrow(
			/pr-1 is torn down, .+ Remove pr-1 again to finish/u,
		);
		expect(await host.records.getPreview("shop", "pr-1")).toBeUndefined();
		expect(await host.records.getReceipt("shop", "pr-1")).toBeUndefined();
		expect(await host.records.listFootprints("shop")).toEqual([
			expect.objectContaining({ target: pr1, removal: true }),
		]);
		// The removal did not complete: the base's instance is still kept.
		expect(await instanceDeletionProblems(host, "shop", ref("A"))).not.toEqual(
			[],
		);
		// Removing it again tears its stack down and retires the footprint.
		await remove();
		expect(destroyed).toEqual(["pr-1", "pr-1"]);
		expect(await host.records.listFootprints("shop")).toEqual([]);
		expect(await instanceDeletionProblems(host, "shop", ref("A"))).toEqual([]);
	});
});

describe("a deploy's receipt", () => {
	it("records the access generation each database was given, which a later provision makes earlier", async () => {
		await deploy("A", applied);
		const before = await host.records.getResource(
			"shop",
			"dev",
			"database",
			"A",
		);
		const receipt = await host.records.getReceipt("shop", "dev");
		if (!receipt) throw new Error("no receipt");
		expect(before?.generation).toEqual(expect.any(String));
		expect(receipt?.databases[0]).toMatchObject({
			instance: ref("A"),
			generation: before?.generation,
		});
		expect(
			accessDrift(receipt, await host.records.listResources("shop")),
		).toMatchObject([{ access: "current" }]);
		// Provisioned again: a new generation, and the deployed application still holds the one it was given.
		await provisionResource({
			root,
			host,
			project: "shop",
			target: dev,
			kind: "database",
			name: "A",
			spec: { neon: {} },
			provider: neon,
			readSecret: async () => undefined,
			runner,
		});
		expect(
			accessDrift(receipt, await host.records.listResources("shop")),
		).toMatchObject([{ access: "earlier" }]);
		// Deploying again applies it.
		await deploy("A", applied);
		expect(
			accessDrift(
				(await host.records.getReceipt("shop", "dev")) ?? { databases: [] },
				await host.records.listResources("shop"),
			),
		).toMatchObject([{ access: "current" }]);
	});
});
