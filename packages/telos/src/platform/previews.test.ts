import { describe, expect, it } from "vitest";
import {
	decodePreviewRecord,
	type PreviewRecord,
	previewBaseProblem,
	previewExists,
	previewInstanceProblem,
	previewRecordsWithReceipts,
	previewRepairProblem,
	previewSourceProblem,
	type ResourceRecord,
	removePreviewAdvice,
	sameRepository,
	sameSource,
	sourceIdentity,
	sourceKey,
} from "./index.ts";

const stored = {
	name: "pr-7",
	environment: "production",
	createdAt: "2026-01-01T00:00:00.000Z",
	expiresAt: "2026-01-08T00:00:00.000Z",
	resources: [],
} as const;

describe("decodePreviewRecord, which every host reads preview records through", () => {
	it("keeps an origin that has what it needs", () => {
		expect(
			decodePreviewRecord({ ...stored, origin: "pr", number: 7, branch: "x" }),
		).toEqual({ ...stored, origin: "pr", number: 7, branch: "x" });
		expect(
			decodePreviewRecord({ ...stored, origin: "manual", branch: "login" }),
		).toEqual({ ...stored, origin: "manual", branch: "login" });
	});

	it("refuses an origin missing what it needs, a branch's, or none", () => {
		for (const origin of [
			{ origin: "pr" },
			{ origin: "branch", branch: "login" },
			{},
		])
			expect(() => decodePreviewRecord({ ...stored, ...origin })).toThrow(
				/its origin is not/u,
			);
		expect(() =>
			previewRecordsWithReceipts([{ ...stored, origin: "pr" }], []),
		).toThrow(/its origin is not/u);
	});

	it("refuses fields of another type", () => {
		expect(() =>
			decodePreviewRecord({ ...stored, origin: "pr", number: "7" }),
		).toThrow(/number or branch/u);
		expect(() =>
			decodePreviewRecord({ ...stored, origin: "manual", expiresAt: 1 }),
		).toThrow(/times or commit/u);
		expect(() =>
			decodePreviewRecord({
				...stored,
				origin: "manual",
				cleanup: { attempts: "1" },
			}),
		).toThrow(/failed removal/u);
	});

	it("refuses a record without its decisions, or recorded to share an instance that is not an environment's", () => {
		const { resources: _none, ...undecided } = stored;
		expect(() =>
			decodePreviewRecord({ ...undecided, origin: "manual" }),
		).toThrow(/records no resource decisions/u);
		expect(() =>
			decodePreviewRecord({
				...stored,
				origin: "manual",
				resources: [
					{
						kind: "database",
						name: "Shared",
						use: "share",
						instance: {
							kind: "database",
							name: "Shared",
							owner: {
								kind: "preview",
								name: "pr-3",
								environment: "production",
							},
						},
					},
				],
			}),
		).toThrow(/shares an instance that is not an environment's/u);
	});
});

const record: PreviewRecord = {
	...stored,
	origin: "pr",
	number: 7,
};

describe("a preview's source", () => {
	const shop = { repository: "acme/shop", directory: "examples/shop" };
	it("is read as stored; a record may have none, and a malformed one is refused", () => {
		const made = decodePreviewRecord({
			...stored,
			origin: "pr",
			number: 7,
			source: { repository: "acme/shop", directory: "./examples/shop/" },
		});
		expect(made.source).toEqual(shop);
		expect(
			decodePreviewRecord({ ...stored, origin: "manual" }),
		).not.toHaveProperty("source");
		expect(() =>
			decodePreviewRecord({
				...stored,
				origin: "manual",
				source: { directory: "." },
			}),
		).toThrow(/names no repository/u);
	});

	it("is one repository and directory, compared without regard to the repository's case", () => {
		expect(sourceIdentity({ repository: "acme/shop" })).toEqual({
			repository: "acme/shop",
			directory: ".",
		});
		for (const directory of ["", ".", "./", "/"])
			expect(sourceIdentity({ repository: "a/b", directory }).directory).toBe(
				".",
			);
		expect(
			sameSource(shop, {
				repository: "Acme/Shop",
				directory: "examples/shop/",
			}),
		).toBe(true);
		expect(sameSource(shop, { repository: "acme/shop", directory: "." })).toBe(
			false,
		);
		expect(
			sameSource(shop, { repository: "fork/shop", directory: "examples/shop" }),
		).toBe(false);
		expect(sourceKey(shop)).not.toMatch(/:.*:/u);
		// A `:` inside a part never moves the separator: these are two sources.
		expect(
			sameSource(
				{ repository: "acme/a", directory: "b:c" },
				{ repository: "acme/a:b", directory: "c" },
			),
		).toBe(false);
		expect(sourceKey({ repository: "acme/a", directory: "b:c" })).toBe(
			"acme/a:b%3Ac",
		);
		expect(sameRepository("Acme/Shop", "acme/shop")).toBe(true);
		expect(sameRepository("acme/shop", "acme/site")).toBe(false);
	});

	it("refuses a deploy of another source, or to a preview whose source nothing says", () => {
		expect(previewSourceProblem(record, shop, shop)).toBeUndefined();
		expect(
			previewSourceProblem(record, shop, {
				repository: "fork/shop",
				directory: "examples/shop",
			}),
		).toMatch(
			/^Preview pr-7 of production was made from acme\/shop \(examples\/shop\), so nothing from fork\/shop \(examples\/shop\) deploys to it\. It is removed when it expires or its own pull request closes/u,
		);
		expect(previewSourceProblem(record, undefined, shop, "console")).toMatch(
			/does not record which repository and directory it was made from.*It is removed when it expires; to remove it now, remove preview pr-7 on its page/u,
		);
	});
});

describe("previewBaseProblem", () => {
	it("refuses a preview named with another base than its record's", () => {
		expect(
			previewBaseProblem(
				{ kind: "preview", name: "pr-7", environment: "staging" },
				record,
			),
		).toMatch(/belongs to environment production, not staging/u);
	});

	it("allows the recorded base, a preview with no record, and an environment", () => {
		expect(
			previewBaseProblem(
				{ kind: "preview", name: "pr-7", environment: "production" },
				record,
			),
		).toBeUndefined();
		expect(
			previewBaseProblem(
				{ kind: "preview", name: "pr-7", environment: "staging" },
				undefined,
			),
		).toBeUndefined();
		expect(
			previewBaseProblem({ kind: "environment", name: "pr-7" }, record),
		).toBeUndefined();
	});
});

describe("previewRepairProblem", () => {
	const instance = (environment: string): ResourceRecord => ({
		kind: "database",
		name: "Main",
		owner: { kind: "preview", name: "pr-7", environment },
		provider: { neon: {} },
		status: "ready",
		generation: "g1",
		source: "telos",
		createdAt: stored.createdAt,
		updatedAt: stored.createdAt,
	});

	it("says nothing while the record, its instances, and its shares agree", () => {
		expect(
			previewRepairProblem(
				{
					...record,
					resources: [
						{
							kind: "database",
							name: "Shared",
							use: "share",
							instance: {
								kind: "database",
								name: "Shared",
								owner: { kind: "environment", name: "production" },
							},
						},
					],
				},
				[instance("production")],
			),
		).toBeUndefined();
	});

	it("blocks a preview owning an instance made for another base", () => {
		expect(previewRepairProblem(record, [instance("staging")])).toMatch(
			/recorded as a preview of production, but database Main .* belongs to staging/u,
		);
	});

	it("blocks a preview recorded to share another environment's instance", () => {
		expect(
			previewRepairProblem(
				{
					...record,
					resources: [
						{
							kind: "database",
							name: "Shared",
							use: "share",
							instance: {
								kind: "database",
								name: "Shared",
								owner: { kind: "environment", name: "staging" },
							},
						},
					],
				},
				[],
			),
		).toMatch(/database Shared \(shared from staging\)/u);
	});
});

describe("removePreviewAdvice", () => {
	it("names the console for a hosted preview, the deployment API for a CLI-created preview, and neither when unknown", () => {
		expect(removePreviewAdvice("pr-7", "console")).toBe(
			"remove preview pr-7 on its page in Telos Console (Remove preview)",
		);
		expect(removePreviewAdvice("pr-7", "cli")).toBe(
			"remove preview pr-7 through the programmatic deployment API",
		);
		expect(removePreviewAdvice("pr-7")).toBe("remove preview pr-7");
		const target = {
			kind: "preview",
			name: "pr-7",
			environment: "staging",
		} as const;
		expect(previewBaseProblem(target, record, "console")).not.toMatch(
			/telos destroy/u,
		);
		expect(previewBaseProblem(target, record)).not.toMatch(/telos destroy/u);
	});
});

describe("an instance made by hand for a preview", () => {
	const decided = (resources: PreviewRecord["resources"]) => ({
		name: "pr-7",
		environment: "production",
		resources,
	});
	const base = {
		kind: "database",
		name: "Shop",
		owner: { kind: "environment", name: "production" },
	} as const;

	it("agrees with the decision its deploy recorded, and is refused before there is one", () => {
		expect(
			previewInstanceProblem(decided([]), "database", "Shop", undefined),
		).toMatch(/no decision recorded for database Shop.*Deploy the preview/u);
		expect(
			previewInstanceProblem(
				decided([
					{ kind: "database", name: "Shop", use: "share", instance: base },
				]),
				"database",
				"Shop",
				undefined,
			),
		).toMatch(/recorded to share database Shop of production/u);
		const fork = decided([
			{ kind: "database", name: "Shop", use: "own", data: "fork" },
		]);
		expect(previewInstanceProblem(fork, "database", "Shop", undefined)).toMatch(
			/--fork production/u,
		);
		expect(
			previewInstanceProblem(fork, "database", "Shop", "production"),
		).toBeUndefined();
		const fresh = decided([
			{ kind: "database", name: "Shop", use: "own", data: "fresh" },
		]);
		expect(
			previewInstanceProblem(fresh, "database", "Shop", "production"),
		).toMatch(/without --fork/u);
		expect(
			previewInstanceProblem(fresh, "database", "Shop", undefined),
		).toBeUndefined();
	});
});

describe("whether a preview exists", () => {
	const instance = (owner: ResourceRecord["owner"]) =>
		({
			kind: "database",
			name: "Shop",
			owner,
			provider: { neon: {} },
			status: "ready",
			generation: "g1",
			source: "telos",
			createdAt: "2026-11-01T00:00:00.000Z",
			updatedAt: "2026-11-01T00:00:00.000Z",
		}) satisfies ResourceRecord;

	it("is its record, or an instance recorded as its, of any base", () => {
		expect(previewExists("pr-7", { name: "pr-7" }, [])).toBe(true);
		expect(previewExists("pr-7", undefined, [])).toBe(false);
		expect(
			previewExists("pr-7", undefined, [
				instance({ kind: "preview", name: "pr-7", environment: "staging" }),
			]),
		).toBe(true);
		// An environment's of that name does not make it exist.
		expect(
			previewExists("pr-7", undefined, [
				instance({ kind: "environment", name: "pr-7" }),
			]),
		).toBe(false);
	});
});
