import { createHash } from "node:crypto";
import {
	instanceStage,
	type ManagedResourceContext,
	type Provider,
} from "telos/platform";

export type UpstashOptions = {
	readonly email: string;
	readonly apiKeySecret?: string;
	readonly region?: string;
	readonly plan?: "free" | "payg";
};

type RedisDatabase = {
	readonly database_id: string;
	readonly database_name: string;
	readonly endpoint?: string;
	readonly rest_token?: string;
};

const API = "https://api.upstash.com/v2/redis";

/** The name is stable across failed attempts and includes the instance's creation time. */
function databaseName({ project, instance }: ManagedResourceContext): string {
	const stage = instanceStage(instance);
	const digest = createHash("sha256")
		.update(
			JSON.stringify([
				project,
				stage,
				instance.name,
				instance.provisionId ?? instance.createdAt,
			]),
		)
		.digest("hex")
		.slice(0, 20);
	return `telos-${digest}`;
}

export function upstash(options: UpstashOptions, request = fetch): Provider {
	const secret = options.apiKeySecret ?? "UpstashApiKey";
	const region = options.region ?? "us-east-1";
	const email = options.email?.trim();

	function client(context: ManagedResourceContext) {
		if (context.instance.kind !== "cache")
			throw new Error("Upstash provisions caches only.");
		if (!email || !/^[^\s@:]+@[^\s@:]+$/u.test(email))
			throw new Error(
				"Upstash needs the account email and a Developer API key.",
			);
		const key = context.readSecret(secret);
		const authorization = `Basic ${Buffer.from(`${email}:${key}`).toString("base64")}`;
		const name = databaseName(context);

		async function call<T>(
			method: string,
			path: string,
			body?: object,
		): Promise<T | undefined> {
			let response: Response;
			try {
				response = await request(`${API}${path}`, {
					method,
					headers: {
						authorization,
						...(body ? { "content-type": "application/json" } : {}),
					},
					...(body ? { body: JSON.stringify(body) } : {}),
					redirect: "error",
					signal: AbortSignal.timeout(30_000),
				});
			} catch {
				throw new Error(
					`Upstash ${method} request failed. Retry to reconcile the cache.`,
				);
			}
			if (response.status === 404 && path.startsWith("/database/"))
				return undefined;
			if (!response.ok)
				throw new Error(
					`Upstash ${method} request failed (HTTP ${response.status}).`,
				);
			if (method === "DELETE") return undefined;
			try {
				return (await response.json()) as T;
			} catch {
				throw new Error(`Upstash ${method} returned invalid JSON.`);
			}
		}

		const byId = (id: string) => `/database/${encodeURIComponent(id)}`;
		async function find(): Promise<RedisDatabase | undefined> {
			const id = context.instance.details?.databaseId;
			if (id) return call<RedisDatabase>("GET", byId(id));
			const databases = await call<RedisDatabase[]>("GET", "/databases");
			if (!Array.isArray(databases))
				throw new Error("Upstash returned an invalid database list.");
			const matches = databases.filter(
				(database) => database.database_name === name,
			);
			if (matches.length > 1)
				throw new Error(`Upstash returned multiple databases named "${name}".`);
			if (matches[0]) {
				const id = matches[0].database_id;
				if (typeof id !== "string" || !id)
					throw new Error("Upstash returned an invalid database ID.");
				const database = await call<RedisDatabase>("GET", byId(id));
				if (!database)
					throw new Error(
						"The Upstash cache disappeared during lookup. Retry to reconcile the cache.",
					);
				return database;
			}
			return undefined;
		}

		return {
			find,
			create: () =>
				call<RedisDatabase>("POST", "/database", {
					database_name: name,
					platform: "aws",
					primary_region: region,
					plan: options.plan ?? "payg",
					tls: true,
					eviction: true,
				}),
			remove: (id: string) => call("DELETE", byId(id)),
		};
	}

	return {
		name: "upstash",
		supports: ["cache"],
		requiredSecrets: (shape) => (shape.caches?.length ? [secret] : []),
		managedResource: {
			async up(context) {
				const api = client(context);
				const existing = await api.find();
				if (!existing && context.instance.details?.databaseId)
					throw new Error(
						"The recorded Upstash database is missing. Check the connection or destroy the stale cache record.",
					);
				const database = existing ?? (await api.create());
				const endpoint = database?.endpoint;
				if (!database?.database_id || !endpoint || !database.rest_token)
					throw new Error(
						"Upstash did not return Redis REST credentials. Check credential protection and the API key's permissions.",
					);
				const host = endpoint.includes(".")
					? endpoint
					: `${endpoint}.upstash.io`;
				if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.upstash\.io$/iu.test(host))
					throw new Error("Upstash returned an invalid Redis endpoint.");
				return {
					access: {
						kind: "upstash",
						url: `https://${host}`,
						token: database.rest_token,
					},
					details: { databaseId: database.database_id, region },
				};
			},
			async destroy(context) {
				const api = client(context);
				const database = await api.find();
				if (database) {
					if (typeof database.database_id !== "string" || !database.database_id)
						throw new Error("Upstash returned an invalid database ID.");
					await api.remove(database.database_id);
				}
			},
		},
	};
}
