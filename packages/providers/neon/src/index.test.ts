import * as pulumi from "@pulumi/pulumi";
import type { RealizeContext } from "telos/platform";
import { describe, expect, it } from "vitest";
import { type NeonFetch, neon } from "./index.ts";

type Recorded = {
	readonly type: string;
	readonly name: string;
	readonly inputs: Record<string, unknown>;
};
const resources: Recorded[] = [];

pulumi.runtime.setMocks({
	newResource: (args) => {
		resources.push({ type: args.type, name: args.name, inputs: args.inputs });
		return {
			id: args.type.endsWith("Project") ? "proj-1" : `${args.name}-id`,
			state: {
				...args.inputs,
				connectionUri:
					"postgresql://telos:pw@ep-1.us-east-1.aws.neon.tech/shop?sslmode=require",
				connectionUriPooler:
					"postgresql://telos:pw@ep-1-pooler.us-east-1.aws.neon.tech/shop?sslmode=require",
				databaseHost: "ep-1.us-east-1.aws.neon.tech",
				databaseHostPooler: "ep-1-pooler.us-east-1.aws.neon.tech",
				databaseUser: "telos",
				databasePassword: "p w",
				defaultBranchId: "br-main",
			},
		};
	},
	call: (args) => args.inputs,
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const value = <T>(output: pulumi.Output<T>) =>
	new Promise<T>((resolve) => output.apply(resolve));
const ofType = (type: string) =>
	resources.filter((resource) => resource.type === type);

const shape = {
	application: "shop",
	stage: "prod",
	runtimes: [],
	databases: [{ name: "Shop" }, { name: "Audit" }],
	webApps: [],
	secrets: [],
};
const context = (): RealizeContext => ({
	root: "/app",
	stage: "prod",
	kind: "database",
	plan: {
		version: 1,
		application: "shop",
		stage: "prod",
		catalogFingerprint: "cat",
		runtimes: [],
		databases: [
			{ name: "Shop", migrations: "databases/Shop/migrations" },
			{ name: "Audit", migrations: "databases/Audit/migrations" },
		],
		secrets: [],
		webApps: [],
	},
	buildDirectory: "/app/.telos/build",
	stageDirectory: "/app/.telos/stages/prod",
	secrets: {},
	readSecret: (name) => {
		if (name === "NeonApiKey") return "neon-key";
		throw new Error(`unset ${name}`);
	},
	realized: { databases: {}, runtimes: {} },
	dependsOn: [],
	log: () => undefined,
});

/** Enough of Neon's API for preflight: auth, regions, project search. */
function fakeNeonApi(
	projects: readonly { name: string; id: string }[] = [],
	options: { readonly orgKey?: boolean } = {},
) {
	const json = (status: number, body: unknown) =>
		new Response(JSON.stringify(body), { status });
	const fetchImpl: NeonFetch = async (input, init) => {
		if (init.headers.authorization !== "Bearer neon-key")
			return json(401, { code: "", message: "authorization failed" });
		const path = new URL(String(input)).pathname.replace("/api/v2", "");
		if (path === "/regions" && options.orgKey)
			return json(404, {
				code: "",
				message: "not allowed for organization API keys",
			});
		if (path === "/regions")
			return json(200, {
				regions: [{ region_id: "aws-us-east-1", name: "US East" }],
			});
		if (path === "/projects")
			return json(200, {
				projects: projects.map((project) => ({
					...project,
					region_id: "aws-us-east-1",
					pg_version: 17,
				})),
			});
		const uri = /^\/projects\/([^/]+)\/connection_uri$/u.exec(path);
		if (uri) {
			const query = new URL(String(input)).searchParams;
			const host = `ep-fork${query.get("pooled") === "true" ? "-pooler" : ""}.us-east-1.aws.neon.tech`;
			return json(200, {
				uri: `postgresql://${query.get("role_name")}:forkpw@${host}/${query.get("database_name")}?sslmode=require&branch=${query.get("branch_id")}&project=${uri[1]}`,
			});
		}
		return json(404, { code: "", message: `no route ${path}` });
	};
	return fetchImpl;
}

describe("neon()", () => {
	it("realizes databases only and asks for the API key secret when it owns some", () => {
		expect(neon().supports).toEqual(["database"]);
		expect(neon().requiredSecrets?.(shape)).toEqual(["NeonApiKey"]);
		expect(neon().requiredSecrets?.({ ...shape, databases: [] })).toEqual([]);
		expect(neon({ apiKeySecret: "NeonKey" }).requiredSecrets?.(shape)).toEqual([
			"NeonKey",
		]);
	});

	it("realizes one project per stage with a placeholder default and every declared database on the default branch", async () => {
		const realized = await neon({ orgId: "org-1", pgVersion: 16 }).realize?.(
			context(),
		);
		await settle();
		const [project] = ofType("neon:index/project:Project");
		expect(project?.inputs).toMatchObject({
			name: "shop-prod",
			regionId: "aws-us-east-1",
			pgVersion: 16,
			orgId: "org-1",
			// Fixed, so adding or reordering declared databases never replaces the project.
			branch: { databaseName: "telos", roleName: "telos" },
		});
		expect(ofType("neon:index/database:Database").map((r) => r.inputs)).toEqual(
			[
				{
					projectId: "proj-1",
					branchId: "br-main",
					name: "shop",
					ownerName: "telos",
				},
				{
					projectId: "proj-1",
					branchId: "br-main",
					name: "audit",
					ownerName: "telos",
				},
			],
		);
		const [provider] = ofType("pulumi:providers:neon");
		expect(Object.keys(provider?.inputs.apiKey as object)).toContain("value");

		const databases = realized?.databases ?? {};
		expect(await value(databases.Shop?.url as pulumi.Output<string>)).toBe(
			"postgresql://telos:p%20w@ep-1-pooler.us-east-1.aws.neon.tech/shop?sslmode=require",
		);
		expect(
			await value(databases.Shop?.directUrl as pulumi.Output<string>),
		).toBe(
			"postgresql://telos:p%20w@ep-1.us-east-1.aws.neon.tech/shop?sslmode=require",
		);
		expect(await value(databases.Audit?.url as pulumi.Output<string>)).toBe(
			"postgresql://telos:p%20w@ep-1-pooler.us-east-1.aws.neon.tech/audit?sslmode=require",
		);
		for (const binding of Object.values(databases))
			expect(await pulumi.isSecret(binding.url)).toBe(true);
		// Its identity: the project, and the default branch its databases are on.
		expect(await value(pulumi.output(realized?.details ?? {}))).toEqual({
			project: "proj-1",
			branch: "br-main",
			region: "aws-us-east-1",
		});
	});

	it("forks an instance as a branch of the project its base's record names", async () => {
		resources.length = 0;
		// Details recorded by an earlier Telos may carry the provider's prefix.
		const preview: RealizeContext = {
			...context(),
			stage: "pr-7",
			fork: {
				from: {
					kind: "database",
					name: "Shop",
					owner: { kind: "environment", name: "dev" },
				},
				details: { "neon.project": "proj-base", "aws.region": "us-east-2" },
			},
		};
		const realized = await neon({ fetch: fakeNeonApi() }).realize?.(preview);
		await settle();
		expect(ofType("neon:index/project:Project")).toHaveLength(0);
		expect(ofType("neon:index/database:Database")).toHaveLength(0);
		const [branch] = ofType("neon:index/branch:Branch");
		expect(branch?.inputs).toEqual({ projectId: "proj-base", name: "pr-7" });
		const [endpoint] = ofType("neon:index/endpoint:Endpoint");
		expect(endpoint?.inputs).toMatchObject({
			projectId: "proj-base",
			branchId: "shop-pr-7-neon-branch-id",
			type: "read_write",
		});
		const databases = realized?.databases ?? {};
		expect(await value(databases.Shop?.url as pulumi.Output<string>)).toBe(
			"postgresql://telos:forkpw@ep-fork-pooler.us-east-1.aws.neon.tech/shop?sslmode=require&branch=shop-pr-7-neon-branch-id&project=proj-base",
		);
		expect(
			await value(databases.Audit?.directUrl as pulumi.Output<string>),
		).toBe(
			"postgresql://telos:forkpw@ep-fork.us-east-1.aws.neon.tech/audit?sslmode=require&branch=shop-pr-7-neon-branch-id&project=proj-base",
		);
		for (const binding of Object.values(databases))
			expect(await pulumi.isSecret(binding.url)).toBe(true);
		expect(await value(pulumi.output(realized?.details ?? {}))).toEqual({
			project: "proj-base",
			branch: "shop-pr-7-neon-branch-id",
			region: "aws-us-east-1",
		});
	});

	it("forks one resource instance from the details its record holds, with no receipt involved", async () => {
		resources.length = 0;
		const from = {
			kind: "database",
			name: "Shop",
			owner: { kind: "environment", name: "dev" },
		} as const;
		const instance: RealizeContext = {
			...context(),
			stage: "pr-7",
			group: "shop",
			fork: { from, details: { "project.shop": "proj-shop" } },
		};
		const realized = await neon({ fetch: fakeNeonApi() }).realize?.(instance);
		await settle();
		expect(ofType("neon:index/project:Project")).toHaveLength(0);
		const [branch] = ofType("neon:index/branch:Branch");
		expect(branch?.inputs).toEqual({
			projectId: "proj-shop",
			name: "pr-7-shop",
		});
		expect(await value(pulumi.output(realized?.details ?? {}))).toMatchObject({
			"project.shop": "proj-shop",
		});
		await expect(
			neon({ fetch: fakeNeonApi() }).realize?.({
				...instance,
				fork: { from, details: {} },
			}) ?? Promise.resolve(),
		).rejects.toThrow(
			"database Shop in dev names no Neon project to fork. Create it again there first.",
		);
	});

	describe("a fork's parent branch", () => {
		const from = {
			kind: "database",
			name: "Shop",
			owner: { kind: "environment", name: "staging" },
		} as const;
		const forkContext = (
			fork: Omit<NonNullable<RealizeContext["fork"]>, "from">,
		): RealizeContext => ({
			...context(),
			stage: "pr-7",
			group: "shop",
			fork: { from, ...fork },
		});
		const branchOf = async (instance: RealizeContext) => {
			resources.length = 0;
			const realized = await neon({ fetch: fakeNeonApi() }).realize?.(instance);
			await settle();
			const [branch] = ofType("neon:index/branch:Branch");
			return {
				inputs: branch?.inputs,
				details: await value(pulumi.output(realized?.details ?? {})),
			};
		};

		it("branches a new fork of a fork from the source's own branch, and records it", async () => {
			// staging/Shop was itself forked from production: its data is on its branch, not its project's default.
			const { inputs, details } = await branchOf(
				forkContext({
					details: {
						"project.shop": "proj-prod",
						branch: "br-staging",
						parentBranch: "br-prod-main",
						region: "aws-us-east-1",
					},
					sourceIsFork: true,
				}),
			);
			expect(inputs).toEqual({
				projectId: "proj-prod",
				name: "pr-7-shop",
				parentId: "br-staging",
			});
			expect(details).toEqual({
				"project.shop": "proj-prod",
				branch: "shop-pr-7-shop-neon-branch-id",
				parentBranch: "br-staging",
				region: "aws-us-east-1",
			});
		});

		it("branches a fork of a fresh instance from its recorded default branch", async () => {
			const { inputs } = await branchOf(
				forkContext({
					details: { "project.shop": "proj-dev", branch: "br-main" },
					sourceIsFork: false,
				}),
			);
			expect(inputs).toEqual({
				projectId: "proj-dev",
				name: "pr-7-shop",
				parentId: "br-main",
			});
		});

		it("branches from the project default only for a fresh source recorded before branches were, and refuses a fork that names none", async () => {
			const fresh = await branchOf(
				forkContext({
					details: { "project.shop": "proj-dev" },
					sourceIsFork: false,
				}),
			);
			// Its databases are on its project's default branch by construction, which Neon branches from without a parent.
			expect(fresh.inputs).toEqual({
				projectId: "proj-dev",
				name: "pr-7-shop",
			});
			expect(fresh.details).not.toHaveProperty("parentBranch");
			await expect(
				neon({ fetch: fakeNeonApi() }).realize?.(
					forkContext({
						details: { "project.shop": "proj-prod" },
						sourceIsFork: true,
					}),
				) ?? Promise.resolve(),
			).rejects.toThrow(
				"database Shop in staging is itself a fork, and its record names no Neon branch",
			);
		});

		it("re-provisions a fork created before parents were passed with exactly its original inputs", async () => {
			// What `realize` was asked for when this fork was first created, before this change.
			const original = { projectId: "proj-prod", name: "pr-7-shop" };
			const { inputs, details } = await branchOf(
				forkContext({
					// The source has since recorded its own branch, which a new fork would branch from.
					details: { "project.shop": "proj-prod", branch: "br-staging" },
					sourceIsFork: true,
					// What this fork recorded when it was created.
					recorded: {
						"project.shop": "proj-prod",
						branch: "br-pr-7",
						region: "aws-us-east-1",
					},
				}),
			);
			expect(inputs).toEqual(original);
			expect(details).not.toHaveProperty("parentBranch");
		});

		it("re-provisions a fork with the parent it recorded at creation, whatever its source now says", async () => {
			const { inputs } = await branchOf(
				forkContext({
					details: { "project.shop": "proj-prod", branch: "br-other" },
					sourceIsFork: true,
					recorded: {
						"project.shop": "proj-prod",
						branch: "br-pr-7",
						parentBranch: "br-staging",
					},
				}),
			);
			expect(inputs).toEqual({
				projectId: "proj-prod",
				name: "pr-7-shop",
				parentId: "br-staging",
			});
		});

		it("refuses details that are not Neon ids, and a fork whose project its source no longer names", async () => {
			await expect(
				neon({ fetch: fakeNeonApi() }).realize?.(
					forkContext({
						details: { "project.shop": "proj-prod", branch: "not an id" },
					}),
				) ?? Promise.resolve(),
			).rejects.toThrow(
				'database Shop in staging records a Neon branch that is not a Neon id ("not an id"), so it cannot be forked.',
			);
			await expect(
				neon({ fetch: fakeNeonApi() }).realize?.(
					forkContext({
						details: { "project.shop": "proj-new", branch: "br-x" },
						recorded: { "project.shop": "proj-prod", branch: "br-pr-7" },
					}),
				) ?? Promise.resolve(),
			).rejects.toThrow("is a branch of Neon project proj-prod");
		});
	});

	it("preflight reports an unset key, a rejected key, an unknown region, and the project's state", async () => {
		const secret = (value?: string) => async () => value;
		const unset = await neon({ fetch: fakeNeonApi() }).preflight?.({
			shape,
			secret: secret(),
		});
		expect(unset?.[0]).toMatchObject({ name: "neon", ok: false });
		expect(unset?.[0]?.detail).toContain(
			"telos secret set --env prod NeonApiKey",
		);
		const rejected = await neon({ fetch: fakeNeonApi() }).preflight?.({
			shape,
			secret: secret("wrong"),
		});
		expect(rejected?.[0]?.detail).toContain("authorization failed");
		const badRegion = await neon({
			fetch: fakeNeonApi(),
			region: "aws-mars-1",
		}).preflight?.({ shape, secret: secret("neon-key") });
		expect(badRegion?.[0]?.detail).toContain("unknown region aws-mars-1");
		const fresh = await neon({ fetch: fakeNeonApi() }).preflight?.({
			shape,
			secret: secret("neon-key"),
		});
		expect(fresh?.map((check) => check.ok)).toEqual([true, true, true]);
		expect(fresh?.[0]?.detail).toBe(
			"will create project shop-prod in aws-us-east-1",
		);
		const existing = await neon({
			fetch: fakeNeonApi([{ name: "shop-prod", id: "proj-1" }]),
		}).preflight?.({ shape, secret: secret("neon-key") });
		expect(existing?.[0]?.detail).toBe(
			"project shop-prod exists (proj-1, aws-us-east-1)",
		);
	});

	it("preflight passes with an organization key, which cannot list regions", async () => {
		const secret = async () => "neon-key";
		const fresh = await neon({
			fetch: fakeNeonApi([], { orgKey: true }),
		}).preflight?.({ shape, secret });
		expect(fresh?.map((check) => check.ok)).toEqual([true, true, true]);
		expect(fresh?.[0]?.detail).toBe(
			"will create project shop-prod in aws-us-east-1 (region not verified with this key)",
		);
		const existing = await neon({
			fetch: fakeNeonApi([{ name: "shop-prod", id: "proj-1" }], {
				orgKey: true,
			}),
		}).preflight?.({ shape, secret });
		expect(existing?.[0]?.detail).toBe(
			"project shop-prod exists (proj-1, aws-us-east-1)",
		);
	});
});
