import type { ManagedResourceContext } from "telos/platform";
import { describe, expect, it } from "vitest";
import { upstash } from "./index.ts";

const context: ManagedResourceContext = {
	project: "shop",
	instance: {
		kind: "cache",
		name: "Sessions",
		source: "telos",
		owner: { kind: "environment", name: "dev" },
		provider: { upstash: {} },
		status: "provisioning",
		claim: { id: "testing", by: "cli", at: "2026-11-30" },
		createdAt: "2026-11-30",
		updatedAt: "2026-11-30",
		provisionId: "instance-1",
	},
	readSecret: () => "developer-key",
};

function stub({ loseCreate = false, missingCredentials = false } = {}) {
	let database: Record<string, unknown> | undefined;
	const requests: string[] = [];
	const request = (async (url: string, init: RequestInit) => {
		const path = url.replace("https://api.upstash.com/v2/redis", "");
		requests.push(`${init.method} ${path}`);
		expect(init.headers).toMatchObject({
			authorization: `Basic ${Buffer.from("dev@example.test:developer-key").toString("base64")}`,
		});
		if (path === "/databases") return Response.json(database ? [database] : []);
		if (path === "/database" && init.method === "POST") {
			const body = JSON.parse(String(init.body));
			expect(body).toEqual({
				database_name: expect.stringMatching(/^telos-[a-f0-9]{20}$/u),
				platform: "aws",
				primary_region: "us-east-2",
				plan: "payg",
				tls: true,
				eviction: true,
			});
			database = {
				database_id: "db-1",
				database_name: body.database_name,
				endpoint: "cache-123",
				...(missingCredentials ? {} : { rest_token: "runtime-token" }),
				password: "never-return-this",
			};
			if (loseCreate) throw new Error("response was lost");
			return Response.json(database);
		}
		if (path === "/database/db-1") {
			if (!database) return new Response(null, { status: 404 });
			if (init.method === "DELETE") {
				database = undefined;
				return Response.json("OK");
			}
			return Response.json(database);
		}
		throw new Error("Unexpected request");
	}) as typeof fetch;
	const provider = upstash(
		{ email: "dev@example.test", region: "us-east-2" },
		request,
	);
	if (!provider.managedResource)
		throw new Error("Expected an Upstash lifecycle.");
	return { api: provider.managedResource, requests };
}

describe("managed Upstash caches", () => {
	it("uses Developer API credentials to create Redis and returns only REST access and public details", async () => {
		const { api, requests } = stub();
		expect(await api.up(context)).toEqual({
			access: {
				kind: "upstash",
				token: "runtime-token",
				url: "https://cache-123.upstash.io",
			},
			details: { databaseId: "db-1", region: "us-east-2" },
		});
		expect(requests).toEqual(["GET /databases", "POST /database"]);
	});

	it("recovers a create with a lost response, then destroys by the recorded ID and tolerates repeated removal", async () => {
		const { api, requests } = stub({ loseCreate: true });
		await expect(api.up(context)).rejects.toThrow(/retry to reconcile/iu);
		const { details } = await api.up(context);
		const ready = { ...context, instance: { ...context.instance, details } };
		await api.up(ready);
		await api.destroy(ready);
		await api.destroy(ready);
		expect(requests).toEqual([
			"GET /databases",
			"POST /database",
			"GET /databases",
			"GET /database/db-1",
			"GET /database/db-1",
			"GET /database/db-1",
			"DELETE /database/db-1",
			"GET /database/db-1",
		]);
	});

	it("can destroy an interrupted provision before an instance has any provider details", async () => {
		const { api, requests } = stub({ missingCredentials: true });
		await expect(api.up(context)).rejects.toThrow(/REST credentials/u);
		await api.destroy(context);
		expect(requests).toEqual([
			"GET /databases",
			"POST /database",
			"GET /databases",
			"GET /database/db-1",
			"DELETE /database/db-1",
		]);
	});
});
