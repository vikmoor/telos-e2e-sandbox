import type {
	OperationClaim,
	ResourceRecord,
	ResourceState,
	Target,
} from "telos/platform";
import { describe, expect, it } from "vitest";
import { resolutionProblem, resolveBindings } from "./bindings.ts";

const dev = { kind: "environment", name: "dev" } as const;
const pr7 = { kind: "preview", name: "pr-7", environment: "dev" } as const;

function record(
	owner: Target,
	name: string,
	state: ResourceState = { status: "ready", generation: "g1" },
	provider: Record<string, Record<string, unknown>> = { neon: {} },
): ResourceRecord {
	return {
		kind: "database",
		name,
		owner,
		provider,
		createdAt: "2026-11-17T00:00:00.000Z",
		updatedAt: "2026-11-17T00:00:00.000Z",
		source: "external" in provider ? "external" : "telos",
		...("external" in provider ? { details: { host: "db.example.test" } } : {}),
		...state,
	} as ResourceRecord;
}

const claim = (by: OperationClaim["by"]): OperationClaim => ({
	id: `${by}-1`,
	at: "2026-11-17T00:00:00.000Z",
	by,
});

const ref = <Owner extends Target>(owner: Owner, name: string) =>
	({ kind: "database", name, owner }) as const;

const statuses = (resolved: ReturnType<typeof resolveBindings>) =>
	resolved.names.map((entry) => [entry.declared, entry.status]);

describe("resolveBindings", () => {
	it("answers an environment's names with its own ready instances, and says what stops the rest", () => {
		const resolved = resolveBindings({
			target: dev,
			bindings: { databases: { Reports: "Warehouse" } },
			declared: ["Shop", "Reports", "Audit", "Jobs", "Old"],
			instances: [
				record(dev, "Shop"),
				record(dev, "Warehouse", {
					status: "provisioning",
					claim: claim("job"),
				}),
				record(dev, "Jobs", {
					status: "failed",
					during: "destroy",
					error: "busy",
				}),
				record(pr7, "Old"),
			],
		});
		expect(statuses(resolved)).toEqual([
			["Shop", "bound"],
			["Reports", "not-ready"],
			["Audit", "missing"],
			["Jobs", "removal-failed"],
			["Old", "missing"],
		]);
		expect(resolved.uses).toEqual([]);
		expect(resolved.conflicts).toEqual([]);
		const [, , , jobs] = resolved.names;
		expect(resolutionProblem(jobs as never, "dev")).toBe(
			"database Jobs: removing resource Jobs in dev failed (busy), so it may be partly gone and does not answer deploys. Delete it again, or bind the name to another resource.",
		);
	});

	it("reports an instance filed under the stage that someone else owns", () => {
		const resolved = resolveBindings({
			target: dev,
			declared: ["Shop"],
			instances: [
				record({ kind: "preview", name: "dev", environment: "prod" }, "Shop"),
			],
		});
		expect(resolved.names[0]).toMatchObject({ status: "foreign" });
	});

	it("marks every name answered by one resource as a conflict", () => {
		const resolved = resolveBindings({
			target: dev,
			bindings: { databases: { Reports: "Shop" } },
			declared: ["Shop", "Reports", "Audit"],
			instances: [record(dev, "Shop"), record(dev, "Audit")],
		});
		expect(statuses(resolved)).toEqual([
			["Shop", "conflict"],
			["Reports", "conflict"],
			["Audit", "bound"],
		]);
		expect(resolved.conflicts).toHaveLength(1);
	});

	it("follows a preview's recorded decisions before its base's settings", () => {
		const resolved = resolveBindings({
			target: pr7,
			declared: ["Shop", "Ledger"],
			instances: [record(dev, "Shop"), record(dev, "Ledger")],
			uses: [
				{
					kind: "database",
					name: "Shop",
					use: "share",
					instance: ref(dev, "Shop"),
				},
			],
			// The settings changed since: they decide only what the record does not.
			rule: () => "fresh",
		});
		expect(resolved.names).toMatchObject([
			{ declared: "Shop", status: "shared", instance: ref(dev, "Shop") },
			{ declared: "Ledger", status: "to-create", data: "fresh" },
		]);
		expect(resolved.uses).toEqual([
			{ kind: "database", name: "Ledger", use: "own", data: "fresh" },
			{
				kind: "database",
				name: "Shop",
				use: "share",
				instance: ref(dev, "Shop"),
			},
		]);
	});

	it("records what a preview's own instance starts as: a fork only where the base's provider forks", () => {
		const decide = (provider: Record<string, Record<string, unknown>>) =>
			resolveBindings({
				target: pr7,
				declared: ["Shop"],
				instances: [
					record(dev, "Shop", { status: "ready", generation: "g1" }, provider),
				],
				rule: () => "fork",
			});
		const neon = decide({ neon: {} });
		expect(neon.uses).toEqual([
			{ kind: "database", name: "Shop", use: "own", data: "fork" },
		]);
		expect(neon.names[0]).toMatchObject({ status: "to-create", data: "fork" });
		// RDS cannot fork: the settings asked for a fork, and the instance starts empty, which is what is recorded.
		const rds = decide({ aws: { region: "us-east-2" } });
		expect(rds.uses).toEqual([
			{ kind: "database", name: "Shop", use: "own", data: "fresh" },
		]);
		expect(rds.names[0]).toMatchObject({ status: "to-create", data: "fresh" });
	});

	it("shares an external base database whatever the settings say", () => {
		const resolved = resolveBindings({
			target: pr7,
			declared: ["Shop"],
			instances: [
				record(
					dev,
					"Shop",
					{ status: "ready", generation: "g1" },
					{ external: {} },
				),
			],
			rule: () => "fork",
		});
		expect(resolved.names[0]).toMatchObject({
			status: "shared",
			instance: ref(dev, "Shop"),
		});
	});

	it("answers a preview's own ready instance, and makes a failed one again only from a ready base", () => {
		const own = {
			kind: "database",
			name: "Shop",
			use: "own",
			data: "fork",
		} as const;
		const failed = record(pr7, "Shop", {
			status: "failed",
			during: "provision",
			error: "quota",
		});
		expect(
			resolveBindings({
				target: pr7,
				declared: ["Shop"],
				instances: [record(dev, "Shop"), record(pr7, "Shop")],
				uses: [own],
			}).names[0],
		).toMatchObject({ status: "bound", instance: ref(pr7, "Shop") });
		expect(
			resolveBindings({
				target: pr7,
				declared: ["Shop"],
				instances: [record(dev, "Shop"), failed],
				uses: [own],
			}).names[0],
		).toMatchObject({ status: "to-create", instance: ref(pr7, "Shop") });
		expect(
			resolveBindings({
				target: pr7,
				declared: ["Shop"],
				instances: [
					record(dev, "Shop", { status: "provisioning", claim: claim("job") }),
					failed,
				],
				uses: [own],
			}).names[0],
		).toMatchObject({ status: "not-ready", instance: ref(pr7, "Shop") });
	});

	it("never makes again a preview instance whose removal failed", () => {
		expect(
			resolveBindings({
				target: pr7,
				declared: ["Shop"],
				instances: [
					record(dev, "Shop"),
					record(pr7, "Shop", {
						status: "failed",
						during: "destroy",
						error: "x",
					}),
				],
				uses: [{ kind: "database", name: "Shop", use: "own", data: "fork" }],
			}).names[0]?.status,
		).toBe("removal-failed");
	});

	it("resumes a preview's own instance a deploy left provisioning, and nothing else in flight", () => {
		const own = {
			kind: "database",
			name: "Shop",
			use: "own",
			data: "fork",
		} as const;
		const resolveOwn = (mine: ResourceRecord, base = record(dev, "Shop")) =>
			resolveBindings({
				target: pr7,
				declared: ["Shop"],
				instances: [base, mine],
				uses: [own],
			}).names[0];
		const interrupted = record(pr7, "Shop", {
			status: "provisioning",
			claim: claim("deploy"),
		});
		const resumed = resolveOwn(interrupted);
		expect(resumed).toMatchObject({
			status: "to-resume",
			instance: ref(pr7, "Shop"),
			from: record(dev, "Shop"),
			data: "fork",
			claim: claim("deploy"),
		});
		expect(resumed && resolutionProblem(resumed, "pr-7")).toBeUndefined();
		// Blocked exactly as before: a job's, the CLI's, one being removed, and one whose removal failed.
		const blocked: [ResourceState, string][] = [
			[{ status: "provisioning", claim: claim("job") }, "not-ready"],
			[{ status: "provisioning", claim: claim("cli") }, "not-ready"],
			[{ status: "destroying", claim: claim("deploy") }, "not-ready"],
			[{ status: "failed", during: "destroy", error: "x" }, "removal-failed"],
		];
		for (const [state, status] of blocked)
			expect(resolveOwn(record(pr7, "Shop", state))).toMatchObject({
				status,
				instance: ref(pr7, "Shop"),
			});
		// Its base not ready: shown as its own, still in flight, as a failed one of its own is.
		expect(
			resolveOwn(
				interrupted,
				record(dev, "Shop", { status: "provisioning", claim: claim("job") }),
			),
		).toMatchObject({ status: "not-ready", instance: ref(pr7, "Shop") });
		// A base environment's instance a deploy left in flight is never resumed by a deploy, nor is a shared one.
		expect(
			resolveBindings({
				target: dev,
				declared: ["Shop"],
				instances: [
					record(dev, "Shop", {
						status: "provisioning",
						claim: claim("deploy"),
					}),
				],
			}).names[0],
		).toMatchObject({ status: "not-ready", instance: ref(dev, "Shop") });
		expect(
			resolveBindings({
				target: pr7,
				declared: ["Shop"],
				instances: [
					record(dev, "Shop", {
						status: "provisioning",
						claim: claim("deploy"),
					}),
				],
				uses: [
					{
						kind: "database",
						name: "Shop",
						use: "share",
						instance: ref(dev, "Shop"),
					},
				],
			}).names[0],
		).toMatchObject({ status: "not-ready", instance: ref(dev, "Shop") });
		// Filed under the preview's name but another preview's: someone else's, not resumed.
		expect(
			resolveOwn(
				record(
					{ kind: "preview", name: "pr-7", environment: "staging" },
					"Shop",
					{ status: "provisioning", claim: claim("deploy") },
				),
			)?.status,
		).toBe("foreign");
	});

	it("points a preview without a base instance at its base", () => {
		const resolved = resolveBindings({
			target: pr7,
			declared: ["Shop"],
			instances: [],
		});
		expect(resolved.names[0]).toMatchObject({
			status: "missing",
			instance: ref(dev, "Shop"),
		});
		expect(resolved.uses).toEqual([]);
	});
});
