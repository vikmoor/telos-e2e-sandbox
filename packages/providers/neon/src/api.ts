/**
 * The slice of Neon's REST API (https://api-docs.neon.tech) that provisioning
 * needs. Plain fetch, no SDK: the shapes are small and stable, and tests
 * inject a fake fetch.
 */

export const NEON_API = "https://console.neon.tech/api/v2";

/** The slice of fetch the client uses, so tests can hand in a plain function. */
export type NeonFetch = (
	input: URL,
	init: {
		readonly method: string;
		readonly headers: Readonly<Record<string, string>>;
		readonly body?: string;
	},
) => Promise<Response>;

export type NeonProject = {
	readonly id: string;
	readonly name: string;
	readonly region_id: string;
	readonly pg_version: number;
};
export type NeonBranch = {
	readonly id: string;
	readonly name: string;
	readonly default?: boolean;
};
export type NeonRole = {
	readonly name: string;
	readonly protected?: boolean;
};
export type NeonDatabase = {
	readonly name: string;
	readonly owner_name: string;
};
export type NeonOperation = {
	readonly id: string;
	readonly action: string;
	readonly status: string;
};
export type NeonRegion = { readonly region_id: string; readonly name: string };

const PENDING = new Set(["scheduling", "running", "cancelling"]);

export class NeonApiError extends Error {
	constructor(
		readonly status: number,
		readonly code: string | undefined,
		message: string,
	) {
		super(message);
		this.name = "NeonApiError";
	}
}

export type NeonClientOptions = {
	readonly apiKey: string;
	readonly fetch?: NeonFetch;
	readonly baseUrl?: string;
	readonly sleep?: (ms: number) => Promise<void>;
};

export type NeonClient = ReturnType<typeof neonClient>;

export function neonClient(options: NeonClientOptions) {
	const base = options.baseUrl ?? NEON_API;
	const doFetch: NeonFetch = options.fetch ?? fetch;
	const sleep =
		options.sleep ??
		((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

	async function call<T>(
		method: "GET" | "POST" | "DELETE",
		path: string,
		query?: Readonly<Record<string, string | boolean | number | undefined>>,
		body?: unknown,
	): Promise<T> {
		const url = new URL(`${base}${path}`);
		for (const [key, value] of Object.entries(query ?? {}))
			if (value !== undefined) url.searchParams.set(key, String(value));
		const response = await doFetch(url, {
			method,
			headers: {
				accept: "application/json",
				authorization: `Bearer ${options.apiKey}`,
				...(body ? { "content-type": "application/json" } : {}),
			},
			...(body ? { body: JSON.stringify(body) } : {}),
		});
		const text = await response.text();
		const parsed = text ? (JSON.parse(text) as unknown) : {};
		if (!response.ok) {
			const error = parsed as { code?: string; message?: string };
			throw new NeonApiError(
				response.status,
				error.code,
				`Neon API ${method} ${path} failed (${response.status}): ${error.message ?? text}`,
			);
		}
		return parsed as T;
	}

	return {
		/** Whether the key is accepted at all. Handles both org-scoped keys and personal keys that require `org_id`. */
		async ping(): Promise<void> {
			try {
				await call("GET", "/projects", { limit: 1 });
			} catch (error) {
				if (
					error instanceof NeonApiError &&
					error.status === 400 &&
					/org_id/iu.test(error.message)
				) {
					const { organizations } = await call<{
						organizations: readonly { id: string }[];
					}>("GET", "/users/me/organizations");
					if (organizations[0]?.id) {
						await call("GET", "/projects", {
							limit: 1,
							org_id: organizations[0].id,
						});
						return;
					}
				}
				throw error;
			}
		},

		async listRegions(): Promise<readonly NeonRegion[]> {
			const { regions } = await call<{ regions: NeonRegion[] }>(
				"GET",
				"/regions",
			);
			return regions;
		},

		/** The project with exactly this name, if any. */
		async findProject(
			name: string,
			orgId?: string,
		): Promise<NeonProject | undefined> {
			let cursor: string | undefined;
			for (;;) {
				const page = await call<{
					projects: NeonProject[];
					pagination?: { cursor?: string };
				}>("GET", "/projects", {
					search: name,
					limit: 100,
					org_id: orgId,
					cursor,
				});
				const match = page.projects.find((project) => project.name === name);
				if (match) return match;
				if (page.projects.length < 100 || !page.pagination?.cursor)
					return undefined;
				cursor = page.pagination.cursor;
			}
		},

		async createProject(input: {
			readonly name: string;
			readonly regionId: string;
			readonly pgVersion: number;
			readonly orgId?: string;
		}): Promise<{
			project: NeonProject;
			branch: NeonBranch;
			roles: NeonRole[];
			databases: NeonDatabase[];
			operations: NeonOperation[];
		}> {
			return call("POST", "/projects", undefined, {
				project: {
					name: input.name,
					region_id: input.regionId,
					pg_version: input.pgVersion,
					...(input.orgId ? { org_id: input.orgId } : {}),
				},
			});
		},

		async deleteProject(projectId: string): Promise<void> {
			await call("DELETE", `/projects/${projectId}`);
		},

		async listBranches(projectId: string): Promise<readonly NeonBranch[]> {
			const { branches } = await call<{ branches: NeonBranch[] }>(
				"GET",
				`/projects/${projectId}/branches`,
			);
			return branches;
		},

		async listRoles(
			projectId: string,
			branchId: string,
		): Promise<readonly NeonRole[]> {
			const { roles } = await call<{ roles: NeonRole[] }>(
				"GET",
				`/projects/${projectId}/branches/${branchId}/roles`,
			);
			return roles;
		},

		async listDatabases(
			projectId: string,
			branchId: string,
		): Promise<readonly NeonDatabase[]> {
			const { databases } = await call<{ databases: NeonDatabase[] }>(
				"GET",
				`/projects/${projectId}/branches/${branchId}/databases`,
			);
			return databases;
		},

		async createDatabase(
			projectId: string,
			branchId: string,
			name: string,
			ownerName: string,
		): Promise<void> {
			await call(
				"POST",
				`/projects/${projectId}/branches/${branchId}/databases`,
				undefined,
				{ database: { name, owner_name: ownerName } },
			);
		},

		async connectionUri(input: {
			readonly projectId: string;
			readonly branchId: string;
			readonly databaseName: string;
			readonly roleName: string;
			readonly pooled: boolean;
		}): Promise<string> {
			const { uri } = await call<{ uri: string }>(
				"GET",
				`/projects/${input.projectId}/connection_uri`,
				{
					branch_id: input.branchId,
					database_name: input.databaseName,
					role_name: input.roleName,
					pooled: input.pooled,
				},
			);
			return uri;
		},

		/** Block until the project has no scheduled or running operations. */
		async waitForOperations(
			projectId: string,
			timeoutMs = 180_000,
		): Promise<void> {
			const deadline = Date.now() + timeoutMs;
			for (;;) {
				const { operations } = await call<{ operations: NeonOperation[] }>(
					"GET",
					`/projects/${projectId}/operations`,
					{ limit: 100 },
				);
				const failed = operations.find(
					(operation) =>
						operation.status === "failed" || operation.status === "error",
				);
				if (failed) {
					throw new Error(
						`Neon operation ${failed.action} (${failed.id}) ${failed.status}.`,
					);
				}
				if (!operations.some((operation) => PENDING.has(operation.status)))
					return;
				if (Date.now() > deadline)
					throw new Error(
						`Neon project ${projectId} still has operations running after ${timeoutMs / 1000}s.`,
					);
				await sleep(1000);
			}
		},
	};
}
