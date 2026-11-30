import { describe, expect, it } from "vitest";
import {
	accessDrift,
	type DeploymentReceipt,
	decodeReceipt,
	previewRecordFromReceipt,
	previewRecordsWithReceipts,
	type ReceiptDatabase,
	type ResourceRecord,
} from "./index.ts";

const dev = { kind: "environment", name: "dev" } as const;
const pr7 = { kind: "preview", name: "pr-7", environment: "dev" } as const;
const ref = { kind: "database", name: "Shop", owner: dev } as const;

const stored: DeploymentReceipt = {
	version: 1,
	application: "shop",
	stage: "dev",
	target: dev,
	provider: "aws+neon",
	deployedAt: "2026-11-17T00:00:00.000Z",
	catalogFingerprint: "fp",
	runtimes: [],
	databases: [
		{
			name: "Shop",
			applied: ["0001.sql"],
			resource: "Shop",
			instance: ref,
			generation: "g1",
		},
	],
	webApps: [],
};

function record(generation: string, external = false): ResourceRecord {
	const fields = {
		kind: "database",
		name: "Shop",
		owner: dev,
		status: "ready",
		generation,
		createdAt: "2026-11-17T00:00:00.000Z",
		updatedAt: "2026-11-17T00:00:00.000Z",
	} as const;
	return external
		? {
				...fields,
				provider: { external: {} },
				details: { host: "db.example.test" },
				source: "external",
			}
		: { ...fields, provider: { neon: {} }, source: "telos" };
}

describe("decodeReceipt", () => {
	it("reads a receipt in the current shape, a database realized by the stage included", () => {
		const local: DeploymentReceipt = {
			...stored,
			databases: [
				...stored.databases,
				{
					name: "Reports",
					applied: [],
					provider: "local",
					resource: "Reports",
					realizedBy: "stage",
				},
			],
		};
		expect(decodeReceipt(local)).toEqual(local);
	});

	it("refuses a receipt in any other shape", () => {
		const { target: _target, ...untargeted } = stored;
		expect(() =>
			decodeReceipt(untargeted as unknown as DeploymentReceipt),
		).toThrow(/names no target/u);
		const answeredByNothing = {
			...stored,
			databases: [{ name: "Shop", resource: "Shop" }],
		};
		expect(() =>
			decodeReceipt(answeredByNothing as unknown as DeploymentReceipt),
		).toThrow(/names no instance and access generation/u);
		expect(() => decodeReceipt({ ...stored, target: pr7 })).toThrow(
			/its target is preview pr-7 of dev, another stage/u,
		);
		expect(() => decodeReceipt({ ...stored, application: 3 })).toThrow(
			/names no application and stage/u,
		);
		const refused = (receipt: unknown, why: RegExp) =>
			expect(() => decodeReceipt(receipt)).toThrow(why);
		refused({ ...stored, version: 2 }, /its version is not one Telos writes/u);
		refused({ ...stored, runtimes: undefined }, /lists no runtimes/u);
		refused({ ...stored, runtimes: [{ name: "app" }] }, /lists no runtimes/u);
		refused({ ...stored, webApps: [{}] }, /lists no web apps/u);
		refused({ ...stored, provider: undefined }, /names no provider/u);
		refused(
			{ ...stored, catalogFingerprint: undefined },
			/has no catalog fingerprint/u,
		);
		refused({ ...stored, deployedAt: 3 }, /has no deploy time/u);
		refused({ ...stored, runId: 3 }, /its run, commit, or revisions/u);
		refused({ ...stored, details: { arn: 3 } }, /its details are not text/u);
		refused(
			{ ...stored, providers: [{ name: "aws" }] },
			/its providers are not listed/u,
		);
		refused(
			{ ...stored, runtimes: [{ name: "app", sha256: "0", url: 3 }] },
			/lists no runtimes/u,
		);
		refused(
			{ ...stored, databases: [{ ...stored.databases[0], applied: "0001" }] },
			/records its migrations or provider in another shape/u,
		);
		const database = stored.databases[0];
		refused(
			{
				...stored,
				databases: [{ ...database, instance: { ...ref, kind: "queue" } }],
			},
			/names no instance and access generation/u,
		);
		refused(
			{
				...stored,
				databases: [
					{ ...database, instance: { kind: "database", owner: dev } },
				],
			},
			/names no instance and access generation/u,
		);
		refused(
			{
				...stored,
				databases: [
					{
						name: "Shop",
						resource: "Shop",
						realizedBy: "stage",
						generation: "g1",
					},
				],
			},
			/both realized by the stage and answered by an instance/u,
		);
	});

	it("types a database as answered by an instance with its access, or realized by the stage, never neither or both", () => {
		// @ts-expect-error A database an instance answered records the access the application was given.
		const noAccess: ReceiptDatabase = {
			name: "Shop",
			resource: "Shop",
			instance: ref,
		};
		// @ts-expect-error A database is answered by something.
		const neither: ReceiptDatabase = { name: "Shop", resource: "Shop" };
		const answered = {
			name: "Shop",
			resource: "Shop",
			instance: ref,
			realizedBy: "stage",
		} as const;
		// @ts-expect-error An instance and the stage's own provider never both answer one database.
		const both: ReceiptDatabase = answered;
		expect([noAccess, neither, both]).toHaveLength(3);
	});
});

describe("a preview read from a receipt left without its record", () => {
	it("reads as that preview, made by hand and already expired; any other receipt stands for none", () => {
		const left = { ...stored, stage: "pr-7", target: pr7 };
		const read = {
			name: "pr-7",
			environment: "dev",
			origin: "manual",
			createdAt: stored.deployedAt,
			deployedAt: stored.deployedAt,
			expiresAt: stored.deployedAt,
			resources: [],
		} as const;
		expect(previewRecordFromReceipt(left)).toEqual(read);
		expect(previewRecordFromReceipt(stored)).toBeUndefined();
		expect(previewRecordsWithReceipts([], [left, stored])).toEqual([read]);
		// A record written for the stage replaces what its receipt said.
		const written = { ...read, expiresAt: "2026-12-01T00:00:00.000Z" };
		expect(previewRecordsWithReceipts([written], [left])).toEqual([written]);
	});
});

describe("the access a deployed application was given (accessDrift)", () => {
	it("is current while the record names the generation the deploy recorded", () => {
		expect(accessDrift(stored, [record("g1")])).toEqual([
			{ database: "Shop", resource: "Shop", instance: ref, access: "current" },
		]);
	});

	it("is earlier once an external database's URL is replaced, or a managed instance provisioned again", () => {
		expect(
			accessDrift(stored, [record("g2", true)]).map((drift) => drift.access),
		).toEqual(["earlier"]);
		expect(
			accessDrift(stored, [record("g3")]).map((drift) => drift.access),
		).toEqual(["earlier"]);
	});

	it("is unknown with no record there now", () => {
		expect(accessDrift(stored, []).map((d) => d.access)).toEqual(["unknown"]);
	});

	it("is uncertain while the record is not ready, though it keeps the generation: provisioned again and failed", () => {
		const failed = {
			...record("g1"),
			status: "failed",
			during: "provision",
			error: "boom",
		} as ResourceRecord;
		expect(accessDrift(stored, [failed]).map((d) => d.access)).toEqual([
			"uncertain",
		]);
	});

	it("leaves out a database the stage realized, which has no instance or access to compare", () => {
		const receipt: DeploymentReceipt = {
			...stored,
			databases: [
				...stored.databases,
				{ name: "Reports", resource: "Reports", realizedBy: "stage" },
			],
		};
		expect(
			accessDrift(receipt, [record("g1")]).map((drift) => drift.database),
		).toEqual(["Shop"]);
	});

	it("compares a preview's shared instance with its base's record", () => {
		const receipt = { ...stored, stage: "pr-7", target: pr7 };
		expect(
			accessDrift(receipt, [record("g2", true)]).map((drift) => [
				drift.instance.owner.name,
				drift.access,
			]),
		).toEqual([["dev", "earlier"]]);
	});
});
