import type * as pulumi from "@pulumi/pulumi";
import type {
	DatabaseOutputs,
	HostCheck,
	Provider,
	Realized,
} from "telos/platform";
import {
	NEON_API,
	type NeonClient,
	type NeonFetch,
	neonClient,
} from "./api.ts";
import {
	BRANCH_DETAIL,
	PARENT_BRANCH_DETAIL,
	readNeonIdentity,
} from "./identity.ts";

export {
	NEON_API,
	NeonApiError,
	type NeonFetch,
	neonClient,
} from "./api.ts";
export {
	type NeonIdentity,
	type NeonIdentityResult,
	readNeonIdentity,
} from "./identity.ts";

export type NeonOptions = {
	/** Stage secret holding a Neon API key. Default `NeonApiKey`. */
	readonly apiKeySecret?: string;
	/** Neon region such as `aws-us-east-1`, the default. */
	readonly region?: string;
	/** Neon organization to create the project in; needed with a personal API key. */
	readonly orgId?: string;
	/** Major Postgres version. Default 17. */
	readonly pgVersion?: number;
	/** Neon project name. Default `<app>-<stage>`. */
	readonly project?: string;
	/** Test seam for API calls. */
	readonly fetch?: NeonFetch;
};

const API_KEYS_URL = "https://console.neon.tech/app/settings/api-keys";
const DEFAULT_REGION = "aws-us-east-1";
const ROLE = "telos";
/** The project's built-in default database, never used by the app. */
const PLACEHOLDER_DATABASE = "telos";

/**
 * Neon as a provider. It realizes database resource instances: one Neon
 * project per instance with a placeholder default database and the
 * instance's Postgres database on its default branch, as resources of the
 * Neon Pulumi provider (generated into ./sdk from the Terraform provider).
 * An instance forked from another (`RealizeContext.fork`) is a branch of
 * that instance's project instead, created from that instance's own
 * branch. Each instance records which project and branch it is
 * (`NeonIdentity`). Runtimes get the pooled connection
 * string; migrations use the direct one. A database is a resource, never
 * part of an environment's configuration: create one on Neon with
 * `telos resource create database <Name> --env <environment> --on neon`,
 * or in the console.
 */
export function neon(options: NeonOptions = {}): Provider {
	const apiKeySecret = options.apiKeySecret ?? "NeonApiKey";
	const regionId = options.region ?? DEFAULT_REGION;
	const pgVersion = options.pgVersion ?? 17;
	const projectName = (application: string, stage: string): string =>
		options.project ?? `${application}-${stage}`;
	const client = (apiKey: string): NeonClient =>
		neonClient({
			apiKey,
			...(options.fetch ? { fetch: options.fetch } : {}),
		});

	return {
		name: "neon",
		supports: ["database"],
		forks: ["database"],
		requiredSecrets: (shape) =>
			shape.databases.length > 0 ? [apiKeySecret] : [],

		async preflight(context) {
			const checks: HostCheck[] = [];
			const apiKey = await context.secret(apiKeySecret);
			if (!apiKey) {
				checks.push({
					name: "neon",
					ok: false,
					detail: `secret ${apiKeySecret} is unset; create a key at ${API_KEYS_URL} and set it with: telos secret set --env ${context.shape.stage} ${apiKeySecret}`,
				});
				return checks;
			}
			const api = client(apiKey);
			try {
				await api.ping();
			} catch (error) {
				checks.push({
					name: "neon",
					ok: false,
					detail: `API key rejected: ${(error as Error).message}`,
				});
				return checks;
			}
			const name = projectName(context.shape.application, context.shape.stage);
			try {
				// Organization API keys cannot list regions; the region is then checked at deploy.
				const regions = await api.listRegions().catch(() => undefined);
				if (
					regions &&
					!regions.some((region) => region.region_id === regionId)
				) {
					checks.push({
						name: "neon",
						ok: false,
						detail: `unknown region ${regionId}; one of ${regions.map((region) => region.region_id).join(", ")}`,
					});
					return checks;
				}
				const unverified = regions
					? ""
					: " (region not verified with this key)";
				const project = await api.findProject(name, options.orgId);
				checks.push({
					name: "neon",
					ok: true,
					detail: project
						? `project ${name} exists (${project.id}, ${project.region_id})`
						: `will create project ${name} in ${regionId}${unverified}`,
				});
			} catch (error) {
				checks.push({
					name: "neon",
					ok: false,
					detail: (error as Error).message,
				});
				return checks;
			}
			for (const database of context.shape.databases) {
				checks.push({
					name: `database ${database.name}`,
					ok: true,
					detail: `provisioned by telos on Neon (project ${name}) on deploy`,
				});
			}
			return checks;
		},

		async realize(context): Promise<Realized> {
			const [pulumiSdk, sdk] = await Promise.all([
				import("@pulumi/pulumi"),
				import("@telos/neon-sdk"),
			]);
			if (context.plan.databases.length === 0) return { databases: {} };
			// A placed group of databases gets its own project, named apart from the stage default's.
			const suffix = context.group ? `-${context.group}` : "";
			const prefix = `${context.plan.application}-${context.stage}${suffix}`;
			const projectKey = context.group ? `project.${context.group}` : "project";
			const apiKey = context.readSecret(apiKeySecret);
			const provider = new sdk.Provider(`${prefix}-neon`, {
				apiKey: pulumiSdk.secret(apiKey),
			});
			const resourceOptions = { provider };

			// A forked instance branches from the instance it copies, by that instance's recorded identity.
			const fork = context.fork;
			if (fork) {
				const what = `${fork.from.kind} ${fork.from.name} in ${fork.from.owner.name}`;
				const source = readNeonIdentity(fork.details, projectKey);
				if (!source.ok)
					throw new Error(
						source.problem === "names no Neon project"
							? `${what} names no Neon project to fork. Create it again there first.`
							: `${what} ${source.problem}, so it cannot be forked.`,
					);
				const baseProject = source.identity.project;
				// This instance as it was last recorded: it exists, and was created with the parent it records.
				const recorded = fork.recorded
					? readNeonIdentity(fork.recorded, projectKey)
					: undefined;
				const existing =
					recorded?.ok && recorded.identity.branch
						? recorded.identity
						: undefined;
				if (existing && existing.project !== baseProject)
					throw new Error(
						`${fork.from.kind} ${fork.from.name} in ${context.stage} is a branch of Neon project ${existing.project}, but ${what} now names project ${baseProject}. Delete it and create it again.`,
					);
				let parentId: string | undefined;
				if (existing) {
					// Exactly what it was created with (none, before Telos passed one): a branch is never re-parented.
					parentId = existing.parentBranch;
				} else if (source.identity.branch) {
					parentId = source.identity.branch;
				} else if (fork.sourceIsFork) {
					throw new Error(
						`${what} is itself a fork, and its record names no Neon branch, so Telos cannot tell which branch holds its data. Create it again there (telos resource create ${fork.from.kind} ${fork.from.name} --env ${fork.from.owner.name}) to record its branch, then fork it.`,
					);
				}
				// Otherwise the source is a fresh instance recorded before Telos kept its branch: its databases are on
				// its project's default branch by construction, which is what Neon branches from without a parent.
				const branch = new sdk.Branch(
					`${prefix}-neon-branch`,
					{
						projectId: baseProject,
						name: `${context.stage}${suffix}`,
						...(parentId ? { parentId } : {}),
					},
					// A changed parent would never move an existing branch's data; it is set only when the branch is created.
					{ ...resourceOptions, ignoreChanges: ["parentId"] },
				);
				const endpoint = new sdk.Endpoint(
					`${prefix}-neon-endpoint`,
					{ projectId: baseProject, branchId: branch.id, type: "read_write" },
					resourceOptions,
				);
				const api = client(apiKey);
				const databases: Record<string, DatabaseOutputs> = {};
				for (const database of context.plan.databases) {
					const databaseName = database.name.toLowerCase();
					const uri = (pooled: boolean) =>
						pulumiSdk.secret(
							pulumiSdk.all([branch.id, endpoint.id]).apply(([branchId]) =>
								api.connectionUri({
									projectId: baseProject,
									branchId,
									databaseName,
									roleName: ROLE,
									pooled,
								}),
							),
						);
					databases[database.name] = { url: uri(true), directUrl: uri(false) };
				}
				context.log(
					`database(s) ${context.plan.databases.map((database) => database.name).join(", ")}: forked from ${fork.from.owner.name} (Neon project ${baseProject}, ${parentId ? `branch ${parentId}` : "its default branch"})`,
				);
				return {
					databases,
					details: {
						[projectKey]: baseProject,
						[BRANCH_DETAIL]: branch.id,
						...(parentId ? { [PARENT_BRANCH_DETAIL]: parentId } : {}),
						region: regionId,
					},
				};
			}

			const name = `${projectName(context.plan.application, context.stage)}${suffix}`;
			let resolvedOrgId = options.orgId;
			if (!resolvedOrgId) {
				try {
					const orgsRes = await fetch(`${NEON_API}/users/me/organizations`, {
						headers: {
							accept: "application/json",
							authorization: `Bearer ${apiKey}`,
						},
					});
					if (orgsRes.ok) {
						const data = (await orgsRes.json()) as {
							readonly organizations?: readonly { readonly id: string }[];
						};
						resolvedOrgId = data.organizations?.[0]?.id;
					}
				} catch {
					// Organization API keys cannot list user organizations and need no orgId.
				}
			}
			// The project's own default database is a fixed placeholder, so which databases the app declares,
			// and in what order, never changes the project itself. Every declared database is created on the
			// default branch explicitly.
			const project = new sdk.Project(
				`${prefix}-neon-project`,
				{
					name,
					regionId,
					pgVersion,
					...(resolvedOrgId ? { orgId: resolvedOrgId } : {}),
					branch: { databaseName: PLACEHOLDER_DATABASE, roleName: ROLE },
				},
				resourceOptions,
			);
			const databases: Record<string, DatabaseOutputs> = {};
			for (const database of context.plan.databases) {
				const databaseName = database.name.toLowerCase();
				const created = new sdk.Database(
					`${prefix}-neon-${databaseName}`,
					{
						projectId: project.id,
						branchId: project.defaultBranchId,
						name: databaseName,
						ownerName: project.databaseUser,
					},
					resourceOptions,
				);
				const url = (host: pulumi.Output<string>) =>
					pulumiSdk.secret(
						pulumiSdk
							.all([
								project.databaseUser,
								project.databasePassword,
								host,
								created.name,
							])
							.apply(
								([user, password, hostname, db]) =>
									`postgresql://${user}:${encodeURIComponent(password)}@${hostname}/${db}?sslmode=require`,
							),
					);
				databases[database.name] = {
					url: url(project.databaseHostPooler),
					directUrl: url(project.databaseHost),
				};
			}
			return {
				databases,
				details: {
					[projectKey]: project.id,
					// Where its databases are, and what a fork of it branches from.
					[BRANCH_DETAIL]: project.defaultBranchId,
					region: regionId,
				},
			};
		},
	};
}
