import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	adoptExternalResource,
	CONSOLE_QUEUES,
	cliTakeOver,
	consoleJobTakeOver,
	externalDatabaseRef,
	externalRecord,
	forgetExternalResource,
	type Host,
	instanceStage,
	NO_TAKE_OVER,
	newClaim,
	type Provider,
	RESOURCE_ACCESS_STAGE,
	SupersededError,
	sealAccessGeneration,
	sweepAccessGenerations,
} from "telos/platform";
import { readResourceAccess, withFixtures } from "telos/platform/fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { localHost as hostAt } from "./local-host.ts";

/** The local host, with the writes tests set records up with. */
const localHost = (root: string) => withFixtures(hostAt(root));

import {
	DEPLOY_TAKE_OVER,
	destroyResource,
	provisionResource,
	type ResourceRunner,
	resolveDatabases,
	type SecretLookup,
} from "./resources.ts";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "telos-resource-claims-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const neon: Provider = { name: "neon", supports: ["database"] };
const spec = { neon: { region: "aws-us-east-2" } };
const keys: SecretLookup = async () => undefined;
const dev = { kind: "environment", name: "dev" } as const;
const shop = { kind: "database", name: "Shop", owner: dev } as const;

function gate() {
	let open: () => void = () => undefined;
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { open, opened };
}

/**
 * A runner whose work waits until released: `started` resolves once it is
 * running, so a test can act while it holds its claim. Each call answers
 * with a URL of its own.
 */
function heldRunner(options: { readonly fail?: string } = {}) {
	const started = gate();
	const release = gate();
	const calls: string[] = [];
	const runner: ResourceRunner = {
		up: async (run) => {
			calls.push(`up ${instanceStage(run.instance)}`);
			started.open();
			await release.opened;
			if (options.fail) throw new Error(options.fail);
			return {
				access: { url: `postgres://held/${run.instance.name}` },
				details: { by: "held" },
			};
		},
		destroy: async (run) => {
			calls.push(`destroy ${instanceStage(run.instance)}`);
			started.open();
			await release.opened;
			if (options.fail) throw new Error(options.fail);
		},
	};
	return { runner, calls, started: started.opened, release: release.open };
}

/** A runner that answers at once with `url`. */
function quickRunner(url: string) {
	const calls: string[] = [];
	const runner: ResourceRunner = {
		up: async (run) => {
			calls.push(`up ${instanceStage(run.instance)}`);
			return { access: { url }, details: { by: url } };
		},
		destroy: async (run) => {
			calls.push(`destroy ${instanceStage(run.instance)}`);
		},
	};
	return { runner, calls };
}

const base = () => ({
	root,
	host: localHost(root),
	project: "shop",
	kind: "database" as const,
	name: "Shop",
	target: dev,
	provider: neon,
	spec,
	readSecret: keys,
	now: () => new Date("2026-11-17T00:00:00.000Z"),
});

/** Write a record file as given. */
function storeRaw(stage: string, record: Record<string, unknown>) {
	mkdirSync(join(root, ".telos", "resources", stage), { recursive: true });
	writeFileSync(
		join(root, ".telos", "resources", stage, "database.Shop.json"),
		JSON.stringify(record),
	);
}

/** The console's resource job queue, as stored. */
async function queue(host: Host, jobs: readonly Record<string, unknown>[]) {
	await host.secrets.set(
		CONSOLE_QUEUES.project,
		CONSOLE_QUEUES.stage,
		CONSOLE_QUEUES.resourceJobs,
		JSON.stringify(jobs),
	);
}

const job = (id: string, status: string) => ({
	id,
	project: "shop",
	owner: dev,
	kind: "database",
	name: "Shop",
	action: "create",
	status,
	createdAt: "2026-11-17T00:00:00.000Z",
});

describe("an operation's claim on an instance", () => {
	it("refuses a second provision started after the first's claim, before any provider work", async () => {
		const options = base();
		const first = heldRunner();
		const running = provisionResource({
			...options,
			claim: newClaim("job", "job-1"),
			runner: first.runner,
		});
		await first.started;
		const second = quickRunner("postgres://second/Shop");
		await expect(
			provisionResource({ ...options, runner: second.runner }),
		).rejects.toThrow(
			/database Shop in dev is being provisioned by console resource job job-1, since .*Wait for it to finish/u,
		);
		expect(second.calls).toEqual([]);
		first.release();
		expect((await running).status).toBe("ready");
	});

	it("refuses a removal while the instance is being provisioned", async () => {
		const options = base();
		const first = heldRunner();
		const running = provisionResource({ ...options, runner: first.runner });
		await first.started;
		const remover = quickRunner("unused");
		await expect(
			destroyResource({ ...options, runner: remover.runner }),
		).rejects.toThrow(/is being provisioned by a telos resource command/u);
		expect(remover.calls).toEqual([]);
		first.release();
		await running;
		expect(
			(
				await options.host.records.getResource(
					"shop",
					"dev",
					"database",
					"Shop",
				)
			)?.status,
		).toBe("ready");
	});

	it("keeps a superseded provision from publishing its success, and removes the connection it sealed", async () => {
		const options = base();
		const first = heldRunner();
		const running = provisionResource({ ...options, runner: first.runner });
		await first.started;
		const second = quickRunner("postgres://second/Shop");
		const taken = await provisionResource({
			...options,
			runner: second.runner,
			takeOver: cliTakeOver(true),
		});
		expect(taken.status).toBe("ready");
		first.release();
		await expect(running).rejects.toBeInstanceOf(SupersededError);
		const record = await options.host.records.getResource(
			"shop",
			"dev",
			"database",
			"Shop",
		);
		expect(record).toMatchObject({
			status: "ready",
			generation: taken.generation,
			details: { by: "postgres://second/Shop" },
		});
		expect(await readResourceAccess(options.host, "shop", shop)).toEqual({
			url: "postgres://second/Shop",
		});
		// Only the published generation is left.
		expect(
			await options.host.secrets.list("shop", RESOURCE_ACCESS_STAGE),
		).toEqual([`dev.database.Shop.${taken.generation}`]);
	});

	it("keeps a superseded provision from publishing its failure", async () => {
		const options = base();
		const first = heldRunner({ fail: "quota exceeded" });
		const running = provisionResource({ ...options, runner: first.runner });
		await first.started;
		await provisionResource({
			...options,
			runner: quickRunner("postgres://second/Shop").runner,
			takeOver: cliTakeOver(true),
		});
		first.release();
		await expect(running).rejects.toThrow(
			/was taken over by another operation.*It had failed: quota exceeded/u,
		);
		expect(
			(
				await options.host.records.getResource(
					"shop",
					"dev",
					"database",
					"Shop",
				)
			)?.status,
		).toBe("ready");
	});

	it("keeps a superseded removal from deleting the record or connection made after it", async () => {
		const options = base();
		await provisionResource({
			...options,
			runner: quickRunner("postgres://old/Shop").runner,
		});
		const remover = heldRunner();
		const removing = destroyResource({ ...options, runner: remover.runner });
		await remover.started;
		// Another removal takes it over and finishes; then the instance is created again.
		await destroyResource({
			...options,
			runner: quickRunner("unused").runner,
			takeOver: cliTakeOver(true),
		});
		const made = await provisionResource({
			...options,
			runner: quickRunner("postgres://new/Shop").runner,
		});
		remover.release();
		await expect(removing).rejects.toBeInstanceOf(SupersededError);
		expect(
			await options.host.records.getResource("shop", "dev", "database", "Shop"),
		).toEqual(made);
		expect(await readResourceAccess(options.host, "shop", shop)).toEqual({
			url: "postgres://new/Shop",
		});
	});

	it("lets a job cut short resume its own claim, and refuses another job's while it is in flight", async () => {
		const options = base();
		// As a job cut short leaves it: provisioning, claimed by the job.
		await options.host.records.putResource("shop", {
			...shop,
			provider: spec,
			status: "provisioning",
			claim: newClaim("job", "job-9"),
			createdAt: "2026-11-17T00:00:00.000Z",
			updatedAt: "2026-11-17T00:00:00.000Z",
		});
		await queue(options.host, [
			job("job-9", "running"),
			job("job-10", "running"),
		]);
		await expect(
			provisionResource({
				...options,
				claim: newClaim("job", "job-10"),
				takeOver: consoleJobTakeOver(options.host, "shop"),
				runner: quickRunner("postgres://ten/Shop").runner,
			}),
		).rejects.toThrow(/being provisioned by console resource job job-9/u);
		const resumed = await provisionResource({
			...options,
			claim: newClaim("job", "job-9"),
			runner: quickRunner("postgres://nine/Shop").runner,
		});
		expect(resumed.status).toBe("ready");
	});

	it("takes over another's work only by the explicit paths", async () => {
		const options = base();
		const putInFlight = async (by: "job" | "cli", id: string) => {
			await options.host.records.putResource("shop", {
				...shop,
				provider: spec,
				status: "provisioning",
				claim: newClaim(by, id),
				createdAt: "2026-11-17T00:00:00.000Z",
				updatedAt: "2026-11-17T00:00:00.000Z",
			});
		};
		const attempt = (takeOver = NO_TAKE_OVER, id = "job-2") =>
			provisionResource({
				...options,
				claim: newClaim("job", id),
				takeOver,
				runner: quickRunner(`postgres://${id}/Shop`).runner,
			});
		const asJob = () => consoleJobTakeOver(options.host, "shop");
		// A job still in flight is not taken over, however old its claim.
		await putInFlight("job", "job-1");
		await queue(options.host, [
			job("job-1", "running"),
			job("job-2", "running"),
		]);
		await expect(attempt(asJob())).rejects.toThrow(
			/console resource job job-1/u,
		);
		// Once the queue shows it failed, the next job takes it over and says so.
		await queue(options.host, [
			job("job-1", "failed"),
			job("job-2", "running"),
		]);
		await expect(attempt(asJob())).resolves.toMatchObject({
			status: "ready",
		});
		// One absent from the queue is no longer in flight either.
		await putInFlight("job", "job-gone");
		await queue(options.host, [job("job-3", "running")]);
		await expect(attempt(asJob(), "job-3")).resolves.toMatchObject({
			status: "ready",
		});
		// The CLI's claim by hand: never by a console job, only by the CLI when told to.
		await putInFlight("cli", "by-hand");
		await queue(options.host, [job("job-4", "running")]);
		await expect(attempt(asJob(), "job-4")).rejects.toThrow(
			/telos resource command run by hand.*--take-over/u,
		);
		await expect(attempt(cliTakeOver(false))).rejects.toThrow(
			/take it over with --take-over/u,
		);
		await expect(attempt(DEPLOY_TAKE_OVER)).rejects.toThrow(/run by hand/u);
		await expect(attempt(cliTakeOver(true))).resolves.toMatchObject({
			status: "ready",
		});
	});

	it("records what a takeover took over while the work runs", async () => {
		const options = base();
		await options.host.records.putResource("shop", {
			...shop,
			provider: spec,
			status: "provisioning",
			claim: newClaim("deploy", "deploy-1"),
			createdAt: "2026-11-17T00:00:00.000Z",
			updatedAt: "2026-11-17T00:00:00.000Z",
		});
		const held = heldRunner();
		const running = provisionResource({
			...options,
			claim: newClaim("deploy", "deploy-2"),
			takeOver: DEPLOY_TAKE_OVER,
			runner: held.runner,
		});
		await held.started;
		expect(
			await options.host.records.getResource("shop", "dev", "database", "Shop"),
		).toMatchObject({
			status: "provisioning",
			claim: { id: "deploy-2", by: "deploy", tookOver: "deploy-1" },
		});
		held.release();
		expect((await running).status).toBe("ready");
	});

	it("refuses a record stored in any shape but the current one", async () => {
		const options = base();
		storeRaw("dev", {
			kind: "database",
			name: "Shop",
			owner: dev,
			provider: spec,
			status: "destroying",
			createdAt: "2026-11-01T00:00:00.000Z",
			updatedAt: "2026-11-01T00:00:00.000Z",
		});
		await expect(
			options.host.records.getResource("shop", "dev", "database", "Shop"),
		).rejects.toThrow(
			/database Shop in dev cannot be read: it is in flight but names no operation claim\. It was written by an earlier Telos/u,
		);
	});
});

describe("an external database belongs to an environment", () => {
	it("is never recorded as a preview's, by type or at run time", async () => {
		const host = localHost(root);
		const preview = {
			kind: "database",
			name: "Shop",
			owner: { kind: "preview", name: "pr-7", environment: "dev" },
		} as const;
		const url = "postgres://app:one@db1.example.test:5432/shop";
		await expect(
			// @ts-expect-error A preview's instance is not an environment's: it cannot be passed.
			adoptExternalResource(host, "shop", { ...preview, access: { url } }),
		).rejects.toThrow(
			/preview pr-7 of dev cannot hold an external database: .* Record it in dev./u,
		);
		expect(() => externalDatabaseRef(preview)).toThrow(
			/cannot hold an external database/u,
		);
		expect(externalDatabaseRef(shop)).toBe(shop);
		expect(await host.records.listResources("shop")).toEqual([]);
		expect(await host.secrets.list("shop", RESOURCE_ACCESS_STAGE)).toEqual([]);
	});
});

describe("a record and the connection it was committed with", () => {
	const url = "postgres://app:one@db1.example.test:5432/shop";
	const replacement = "postgres://app:two@db2.example.test:5432/shop";

	it("leaves the committed record and connection when publishing a replacement fails", async () => {
		const host = localHost(root);
		const adopted = await adoptExternalResource(host, "shop", {
			...shop,
			access: { url },
		});
		const failing: Host = {
			...host,
			records: {
				...host.records,
				putResourceIfUnchanged: async () => {
					throw new Error("the store went away");
				},
			},
		};
		await expect(
			adoptExternalResource(
				failing,
				"shop",
				{ ...shop, access: { url: replacement } },
				new Date(),
				"existing",
			),
		).rejects.toThrow(/the store went away/u);
		expect(
			await host.records.getResource("shop", "dev", "database", "Shop"),
		).toEqual(adopted);
		expect(await readResourceAccess(host, "shop", shop)).toEqual({ url });
		// Whether the write committed was unknown when it threw, so the replacement's generation
		// is kept; no record names it, so the sweep collects it once it is old enough.
		const sealed = await host.secrets.list("shop", RESOURCE_ACCESS_STAGE);
		expect(sealed).toHaveLength(2);
		await sweepAccessGenerations(
			host,
			"shop",
			new Date(Date.now() + 2 * 3_600_000),
		);
		expect(await host.secrets.list("shop", RESOURCE_ACCESS_STAGE)).toEqual([
			`dev.database.Shop.${adopted.generation}`,
		]);
	});

	/** `host`, whose resource record writes commit and then answer as `answer` says. */
	const committing = (
		host: Host,
		answer: "throw" | "false",
		only: (instance: { readonly status: string }) => boolean = () => true,
	): Host => ({
		...host,
		records: {
			...host.records,
			putResourceIfUnchanged: async (project, instance, expected) => {
				const written = await host.records.putResourceIfUnchanged(
					project,
					instance,
					expected,
				);
				if (!written || !only(instance)) return written;
				if (answer === "throw") throw new Error("connection reset");
				// As an SDK retry of the committed write, failing its own condition.
				return false;
			},
		},
	});

	it("recognises a replacement whose write committed but whose answer was lost", async () => {
		for (const answer of ["throw", "false"] as const) {
			const host = localHost(root);
			const before = await adoptExternalResource(host, "shop", {
				...shop,
				access: { url },
			});
			const replaced = await adoptExternalResource(
				committing(host, answer),
				"shop",
				{ ...shop, access: { url: replacement } },
				new Date(),
				"existing",
			);
			expect(
				await host.records.getResource("shop", "dev", "database", "Shop"),
			).toEqual(replaced);
			// The access it names is the workspace's: never removed by its own writer.
			expect(await readResourceAccess(host, "shop", shop)).toEqual({
				url: replacement,
			});
			// The access the replaced record named went, once the new one was known to be on file.
			expect(await host.secrets.list("shop", RESOURCE_ACCESS_STAGE)).toEqual([
				`dev.database.Shop.${replaced.generation}`,
			]);
			expect(replaced.generation).not.toBe(before.generation);
			await forgetExternalResource(host, "shop", replaced);
		}
	});

	it("recognises a first record whose write committed but whose answer was lost", async () => {
		const host = localHost(root);
		const adopted = await adoptExternalResource(
			committing(host, "throw"),
			"shop",
			{ ...shop, access: { url } },
		);
		expect(await readResourceAccess(host, "shop", shop)).toEqual({ url });
		expect(adopted.generation).toBeDefined();
	});

	it("removes a replacement's generation when it genuinely lost, and keeps the record that won", async () => {
		const host = localHost(root);
		const adopted = await adoptExternalResource(host, "shop", {
			...shop,
			access: { url },
		});
		let winner: { readonly generation?: string } | undefined;
		// Another writer replaces the record between this one's read and its write.
		const racing: Host = {
			...host,
			records: {
				...host.records,
				putResourceIfUnchanged: async (project, instance, expected) => {
					if (!winner)
						winner = await adoptExternalResource(
							host,
							"shop",
							{
								...shop,
								access: { url: "postgres://app:w@db3.example.test/shop" },
							},
							new Date(),
							"existing",
						);
					return host.records.putResourceIfUnchanged(
						project,
						instance,
						expected,
					);
				},
			},
		};
		await expect(
			adoptExternalResource(
				racing,
				"shop",
				{ ...shop, access: { url: replacement } },
				new Date(),
				"existing",
			),
		).rejects.toThrow();
		expect(winner?.generation).toBeDefined();
		expect(winner?.generation).not.toBe(adopted.generation);
		expect(
			await host.records.getResource("shop", "dev", "database", "Shop"),
		).toMatchObject({ generation: winner?.generation });
		expect(await readResourceAccess(host, "shop", shop)).toEqual({
			url: "postgres://app:w@db3.example.test/shop",
		});
		// The loser's generation is gone at once: nothing in flight could name it.
		expect(await host.secrets.list("shop", RESOURCE_ACCESS_STAGE)).toEqual([
			`dev.database.Shop.${winner?.generation}`,
		]);
	});

	it("keeps a generation whose publication cannot be established, for the sweep", async () => {
		const host = localHost(root);
		let written = false;
		// The write fails, and so does every read after it.
		const unknown: Host = {
			...host,
			records: {
				...host.records,
				putResourceIfUnchanged: async () => {
					written = true;
					throw new Error("connection reset");
				},
				getResource: async (...args) => {
					if (written) throw new Error("the store went away");
					return host.records.getResource(...args);
				},
			},
		};
		await expect(
			adoptExternalResource(unknown, "shop", { ...shop, access: { url } }),
		).rejects.toThrow(/connection reset/u);
		expect(await host.secrets.list("shop", RESOURCE_ACCESS_STAGE)).toHaveLength(
			1,
		);
	});

	it("recognises a provision whose ready record committed but whose answer was lost", async () => {
		for (const answer of ["throw", "false"] as const) {
			const options = base();
			const ready = await provisionResource({
				...options,
				host: committing(
					options.host,
					answer,
					(instance) => instance.status === "ready",
				),
				runner: quickRunner(`postgres://${answer}/Shop`).runner,
			});
			expect(ready.status).toBe("ready");
			expect(
				await options.host.records.getResource(
					"shop",
					"dev",
					"database",
					"Shop",
				),
			).toMatchObject({ status: "ready", generation: ready.generation });
			expect(await readResourceAccess(options.host, "shop", shop)).toEqual({
				url: `postgres://${answer}/Shop`,
			});
		}
	});

	it("never combines one generation's details with another's URL while a replacement is sealed", async () => {
		const host = localHost(root);
		await adoptExternalResource(host, "shop", { ...shop, access: { url } });
		// Sealed, not yet published: readers still see the committed pair.
		await sealAccessGeneration(host, "shop", shop, { url: replacement });
		const resolved = await resolveDatabases({
			host,
			project: "shop",
			target: dev,
			declared: ["Shop"],
		});
		expect(resolved.bound[0]?.access.url).toBe(url);
		expect(resolved.bound[0]?.instance.details).toEqual({
			host: "db1.example.test",
		});
	});

	it("keeps the connection recorded again under the same name while a forget finishes", async () => {
		const host = localHost(root);
		await adoptExternalResource(host, "shop", { ...shop, access: { url } });
		let readopted = false;
		// Between the forget's delete and its removal of the connection, the name is recorded again.
		const interleaved: Host = {
			...host,
			records: {
				...host.records,
				deleteResourceIfUnchanged: async (project, expected) => {
					const deleted = await host.records.deleteResourceIfUnchanged(
						project,
						expected,
					);
					await adoptExternalResource(
						host,
						"shop",
						{ ...shop, access: { url: replacement } },
						new Date(),
						"new",
					);
					readopted = true;
					return deleted;
				},
			},
		};
		await forgetExternalResource(
			interleaved,
			"shop",
			await externalRecord(interleaved, "shop", shop),
		);
		expect(readopted).toBe(true);
		expect(await readResourceAccess(host, "shop", shop)).toEqual({
			url: replacement,
		});
	});

	it("sweeps generations no record names once they are old enough", async () => {
		const host = localHost(root);
		const kept = await adoptExternalResource(
			host,
			"shop",
			{ ...shop, access: { url } },
			new Date("2026-11-17T00:00:00.000Z"),
		);
		const stale = await sealAccessGeneration(
			host,
			"shop",
			shop,
			{ url: replacement },
			new Date("2026-11-17T00:00:00.000Z"),
		);
		const recent = await sealAccessGeneration(
			host,
			"shop",
			shop,
			{ url: replacement },
			new Date("2026-11-17T01:30:00.000Z"),
		);
		const gone = await sealAccessGeneration(
			host,
			"shop",
			{ ...shop, owner: { kind: "environment", name: "old" } },
			{ url: replacement },
			new Date("2026-11-17T00:00:00.000Z"),
		);
		const removed = await sweepAccessGenerations(
			host,
			"shop",
			new Date("2026-11-17T02:00:00.000Z"),
		);
		expect([...removed].sort()).toEqual(
			[`dev.database.Shop.${stale}`, `old.database.Shop.${gone}`].sort(),
		);
		expect(
			[...(await host.secrets.list("shop", RESOURCE_ACCESS_STAGE))].sort(),
		).toEqual(
			[
				`dev.database.Shop.${kept.generation}`,
				`dev.database.Shop.${recent}`,
			].sort(),
		);
	});
});
