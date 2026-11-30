import { describe, expect, it } from "vitest";
import {
	databaseBindingProblems,
	decodeResourceInstance,
	type ExternalInstance,
	environmentNameProblem,
	heldBy,
	inState,
	instancesOf,
	isPullRequestPreviewName,
	newClaim,
	ownerProblem,
	pullRequestNumber,
	pullRequestPreviewName,
	type ResourceRecord,
	removedWithOwner,
	resolveTarget,
	retries,
	type Target,
	targetEnvironment,
	targetLabel,
	targetStage,
	upgradeTarget,
	validateConfigDocument,
} from "./index.ts";

const known = {
	environments: ["production", "staging"],
	previews: [
		{
			name: "pr-7",
			environment: "production",
			createdAt: "2026-10-01T00:00:00.000Z",
		},
	],
};

const preview: Target = {
	kind: "preview",
	name: "pr-7",
	environment: "production",
};

describe("resolveTarget", () => {
	it("reads a declared name as that environment", () => {
		expect(resolveTarget("staging", known)).toEqual({
			kind: "environment",
			name: "staging",
		});
	});

	it("reads a name with a preview record as that preview of its base", () => {
		expect(resolveTarget("pr-7", known)).toEqual(preview);
	});

	it("reads any other name as an environment that is not configured", () => {
		expect(resolveTarget("scratch", known)).toEqual({
			kind: "environment",
			name: "scratch",
		});
	});

	it("reads a name the caller says is a preview as one, after declared names", () => {
		expect(resolveTarget("demo", { ...known, base: "staging" })).toEqual({
			kind: "preview",
			name: "demo",
			environment: "staging",
		});
		expect(resolveTarget("staging", { ...known, base: "production" })).toEqual({
			kind: "environment",
			name: "staging",
		});
	});

	it("recognizes a preview by its environment's prefix only after its record, and refuses an ambiguous one", () => {
		const prefixes = [{ environment: "staging", prefix: "pr-" }];
		expect(resolveTarget("pr-9", { ...known, prefixes })).toEqual({
			kind: "preview",
			name: "pr-9",
			environment: "staging",
		});
		// The record wins over the prefix rule.
		expect(resolveTarget("pr-7", { ...known, prefixes })).toEqual(preview);
		expect(resolveTarget("pr-", { ...known, prefixes })).toEqual({
			kind: "environment",
			name: "pr-",
		});
		expect(() =>
			resolveTarget("pr-9", {
				...known,
				prefixes: [...prefixes, { environment: "production", prefix: "pr-" }],
			}),
		).toThrow(/could be a preview of staging or production/u);
	});

	it("prefers the declared environment when a preview record has its name", () => {
		expect(
			resolveTarget("staging", {
				environments: new Set(["staging"]),
				previews: [{ name: "staging", environment: "production" }],
			}),
		).toEqual({ kind: "environment", name: "staging" });
	});
});

describe("target helpers", () => {
	it("deploys as its own name and reads its base's settings", () => {
		expect(targetStage(preview)).toBe("pr-7");
		expect(targetEnvironment(preview)).toBe("production");
		expect(targetStage({ kind: "environment", name: "staging" })).toBe(
			"staging",
		);
		expect(targetEnvironment({ kind: "environment", name: "staging" })).toBe(
			"staging",
		);
	});

	it("names a preview with its base", () => {
		expect(targetLabel(preview)).toBe("preview pr-7 of production");
		expect(targetLabel({ kind: "environment", name: "staging" })).toBe(
			"staging",
		);
	});
});

describe("upgradeTarget", () => {
	it("reads a stored preview target's `from` as its base environment", () => {
		expect(
			upgradeTarget({ kind: "preview", name: "pr-7", from: "production" }),
		).toEqual(preview);
	});

	it("leaves current targets as they are", () => {
		expect(upgradeTarget(preview)).toEqual(preview);
		expect(upgradeTarget({ kind: "environment", name: "staging" })).toEqual({
			kind: "environment",
			name: "staging",
		});
	});

	it("reads a preview stored without a base as the environment it deployed as", () => {
		expect(upgradeTarget({ kind: "preview", name: "demo" })).toEqual({
			kind: "environment",
			name: "demo",
		});
	});
});

describe("pull request preview names", () => {
	it("builds and parses one name per pull request", () => {
		expect(pullRequestPreviewName(42)).toBe("pr-42");
		expect(pullRequestNumber("pr-42")).toBe(42);
		expect(pullRequestNumber("pr-042")).toBeUndefined();
		expect(pullRequestNumber("pr-x")).toBeUndefined();
		expect(isPullRequestPreviewName("pr-0")).toBe(true);
		expect(isPullRequestPreviewName("preview")).toBe(false);
	});

	it("keeps preview names and the pull request pattern from environments", () => {
		expect(environmentNameProblem("pr-12")).toMatch(
			/reserved for pull request previews/u,
		);
		expect(
			environmentNameProblem("demo", [
				{ name: "demo", environment: "production" },
			]),
		).toMatch(/"demo" is a preview of production/u);
		expect(environmentNameProblem("staging", known.previews)).toBeUndefined();
	});
});

const fields = {
	kind: "database",
	name: "Shop",
	provider: { neon: {} },
	status: "ready",
	generation: "g1",
	createdAt: "2026-11-01T00:00:00.000Z",
	updatedAt: "2026-11-01T00:00:00.000Z",
	source: "telos",
} as const;

describe("resource instance records", () => {
	type Stored = Readonly<Record<string, unknown>>;
	const stored = (extra: Stored = {}): Stored => ({
		...fields,
		owner: { kind: "environment", name: "staging" },
		...extra,
	});
	const production = { kind: "environment", name: "production" } as const;

	it("reads a record as it is stored, its owner and fork included", () => {
		const read = decodeResourceInstance(stored({ owner: preview }));
		expect(read).toEqual({ ...fields, owner: preview });
		expect(removedWithOwner(read)).toBe(true);
		const forkOf = { kind: "database", name: "Shop", owner: production };
		const own = decodeResourceInstance(stored({ forkOf }));
		expect(own).toEqual({
			...fields,
			owner: { kind: "environment", name: "staging" },
			forkOf,
		});
		// An environment's instance stays when its application is torn down, forked or not.
		expect(removedWithOwner(own)).toBe(false);
	});

	it("refuses a record in any other shape", () => {
		const { owner: _owner, ...ownerless } = stored();
		expect(() => decodeResourceInstance(ownerless)).toThrow(
			/names no owner.*remove it and create the resource again/u,
		);
		const { generation: _generation, ...ungenerated } = stored();
		expect(() => decodeResourceInstance(ungenerated)).toThrow(
			/ready but names no access generation/u,
		);
		expect(() =>
			decodeResourceInstance(stored({ status: "failed", error: "quota" })),
		).toThrow(/does not say what failed/u);
		expect(() =>
			decodeResourceInstance(stored({ status: "destroying" })),
		).toThrow(/names no operation claim/u);
		const { source: _source, ...unsourced } = stored();
		expect(() => decodeResourceInstance(unsourced)).toThrow(
			/does not say who made it/u,
		);
		// A fork as an earlier Telos stored it: its environment's name.
		expect(() =>
			decodeResourceInstance(stored({ forkOf: "production" })),
		).toThrow(/forkOf is not an environment's instance of the resource/u);
		expect(() =>
			decodeResourceInstance(
				stored({ forkOf: { kind: "database", name: "Shop", owner: preview } }),
			),
		).toThrow(/forkOf is not an environment's instance/u);
		expect(() =>
			decodeResourceInstance(stored({ details: { host: 5 } })),
		).toThrow(/details are not text/u);
		expect(() => decodeResourceInstance(stored({ provider: "neon" }))).toThrow(
			/names no provider/u,
		);
		// Placement names exactly one provider.
		expect(() => decodeResourceInstance(stored({ provider: {} }))).toThrow(
			/names no provider/u,
		);
		expect(() =>
			decodeResourceInstance(stored({ provider: { neon: {}, aws: {} } })),
		).toThrow(/names no provider/u);
	});

	it("derives an instance's lifetime from its owner alone", () => {
		expect(removedWithOwner({ owner: preview })).toBe(true);
		expect(
			removedWithOwner({ owner: { kind: "environment", name: "staging" } }),
		).toBe(false);
	});

	it("says when an instance belongs to someone else of the same name", () => {
		const own: ResourceRecord = {
			...fields,
			owner: { kind: "environment", name: "pr-7" },
		};
		expect(heldBy(own, preview)).toBe(false);
		expect(instancesOf([own], preview)).toEqual([]);
		expect(ownerProblem(own, preview)).toMatch(
			/belongs to environment pr-7, not preview pr-7 of production/u,
		);
		expect(
			ownerProblem(own, { kind: "environment", name: "pr-7" }),
		).toBeUndefined();
		expect(
			ownerProblem(
				{ ...fields, owner: preview },
				{
					kind: "preview",
					name: "pr-7",
					environment: "staging",
				},
			),
		).toMatch(/belongs to preview pr-7 of production/u);
	});
});

describe("resource instance state", () => {
	const failedAt = (extra: Readonly<Record<string, unknown>> = {}) => ({
		...fields,
		status: "failed",
		error: "quota",
		during: "provision",
		owner: { kind: "environment", name: "staging" },
		...extra,
	});

	it("keeps what failed on a failure, and nothing of it once it leaves", () => {
		const removal = decodeResourceInstance(failedAt({ during: "destroy" }));
		expect(removal).toMatchObject({
			status: "failed",
			during: "destroy",
			error: "quota",
		});
		expect(retries(removal)).toEqual({ create: false, remove: true });
		expect(retries(decodeResourceInstance(failedAt()))).toEqual({
			create: true,
			remove: false,
		});
		if (removal.source !== "telos") throw new Error("a record of Telos's own");
		const ready = inState(removal, { status: "ready", generation: "g2" });
		expect(ready.status).toBe("ready");
		expect(ready).not.toHaveProperty("error");
		expect(ready).not.toHaveProperty("during");
	});

	it("types a ready record with the access generation it was committed with", () => {
		const { generation: _generation, ...before } = fields;
		// @ts-expect-error A ready record names its generation.
		const bare: ResourceRecord = { ...before, owner: preview };
		expect(bare.status).toBe("ready");
	});

	it("reads an external database as its own variant, only ever an environment's and ready", () => {
		const external = {
			...fields,
			source: "external",
			provider: { external: {} },
			details: { host: "db.example.test" },
		} as const;
		const recorded = decodeResourceInstance({
			...external,
			owner: { kind: "environment", name: "production" },
		});
		expect(recorded).toMatchObject({
			source: "external",
			status: "ready",
			owner: { kind: "environment", name: "production" },
		});
		expect(() =>
			decodeResourceInstance({ ...external, owner: preview }),
		).toThrow(/only ever an environment's/u);
		// One of Telos's own on the external provider would be mistaken for an external database.
		expect(() =>
			decodeResourceInstance({ ...external, source: "telos", owner: preview }),
		).toThrow(/not recorded as an external database/u);
		const owned = (record: ExternalInstance) => record.owner.name;
		// @ts-expect-error An external database is an environment's, and always ready.
		owned({ ...external, owner: preview });
		owned({
			...external,
			owner: { kind: "environment", name: "production" },
			// @ts-expect-error An external database is never in flight.
			status: "provisioning",
			claim: newClaim("cli"),
		});
	});

	it("stores a record as it is: state flat, a fork as the instance it was forked from", () => {
		const fork: ResourceRecord = {
			...fields,
			owner: preview,
			status: "failed",
			during: "destroy",
			error: "busy",
			forkOf: {
				kind: "database",
				name: "Shop",
				owner: { kind: "environment", name: "production" },
			},
		};
		const written = JSON.parse(JSON.stringify(fork));
		expect(decodeResourceInstance(written)).toEqual(fork);
	});
});

describe("databaseBindingProblems", () => {
	it("groups declared names by the resource they resolve to, explicit or by name", () => {
		expect(databaseBindingProblems(["Shop", "Reports"], undefined)).toEqual([]);
		expect(
			databaseBindingProblems(["Shop", "Reports"], {
				databases: { Reports: "Shop" },
			}),
		).toEqual([
			"the database Shop would answer Shop and Reports. A database answers one declared name: bind all but one of them to another database.",
		]);
		expect(
			databaseBindingProblems(
				["Shop", "Reports", "Audit"],
				{ databases: { Reports: "Main", Audit: "Main" } },
				'Environment "dev"',
			),
		).toEqual([
			'Environment "dev": the database Main would answer Reports and Audit. A database answers one declared name: bind all but one of them to another database.',
		]);
	});

	it("is part of configuration validation when the declared names are known", () => {
		const document = {
			version: 5,
			environments: {
				dev: {
					provider: { aws: { region: "us-east-1" } },
					bindings: { databases: { Reports: "Shop" } },
				},
			},
		} as const;
		const names = { runtimes: [], webApps: [], databases: ["Shop", "Reports"] };
		expect(validateConfigDocument(document, names)).toContainEqual(
			expect.stringContaining(
				"the database Shop would answer Shop and Reports",
			),
		);
		// Without the names, the document stays readable.
		expect(validateConfigDocument(document)).toEqual([]);
	});
});
