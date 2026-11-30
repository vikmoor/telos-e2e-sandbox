import { describe, expect, it } from "vitest";
import { migrateConnections } from "./connection-migration.ts";
import {
	connectionId,
	connectionKey,
	deleteConnection,
	findConnection,
	type Host,
	legacyProviderSecret,
	listConnections,
	type NewConnection,
	parseConnectionId,
	qualifyConnection,
	readConnection,
	usableConnection,
	viewConnection,
	writableConnection,
	writeConnection,
} from "./index.ts";

/** Just enough of a host for connection records: secrets in memory. */
function host(): Host {
	const store = new Map<string, Map<string, string>>();
	const at = (project: string, stage: string) => {
		const key = `${project}/${stage}`;
		let map = store.get(key);
		if (!map) {
			map = new Map();
			store.set(key, map);
		}
		return map;
	};
	return {
		name: "memory",
		describe: () => "memory",
		secrets: {
			list: async (project, stage) => [...at(project, stage).keys()].sort(),
			get: async (project, stage, name) => at(project, stage).get(name),
			set: async (project, stage, name, value) => {
				at(project, stage).set(name, value);
			},
			unset: async (project, stage, name) => {
				at(project, stage).delete(name);
			},
			compareAndSet: async (project, stage, name, expected, value) => {
				if (at(project, stage).get(name) !== expected) return false;
				at(project, stage).set(name, value);
				return true;
			},
		},
		records: {} as Host["records"],
		state: async () => ({ backendUrl: "", env: {} }),
		check: async () => [],
	};
}

describe("connection ids", () => {
	it("names the default connection by provider and a named one with a colon", () => {
		expect(connectionId("neon")).toBe("neon");
		expect(connectionId("neon", "work")).toBe("neon:work");
		expect(parseConnectionId("neon:work")).toEqual({
			provider: "neon",
			name: "work",
		});
		expect(parseConnectionId("aws")).toEqual({ provider: "aws" });
		expect(parseConnectionId("nope:x")).toBeUndefined();
		expect(parseConnectionId("neon:")).toBeUndefined();
		expect(qualifyConnection("neon", "work")).toBe("neon:work");
		expect(qualifyConnection("neon", "neon:work")).toBe("neon:work");
		expect(qualifyConnection("neon", "neon")).toBe("neon");
		expect(connectionKey("neon:work")).toBe("connection:neon:work");
	});

	it("recognizes the secret names connections used to live in", () => {
		expect(legacyProviderSecret("NeonApiKey")).toEqual({ provider: "neon" });
		expect(legacyProviderSecret("NeonApiKeyWork")).toEqual({
			provider: "neon",
			name: "work",
		});
		expect(legacyProviderSecret("CloudflareApiTokenSideProject")).toEqual({
			provider: "cloudflare",
			name: "side-project",
		});
		expect(legacyProviderSecret("StripeKey")).toBeUndefined();
	});
});

describe("connection records", () => {
	it("stores one record per connection in the workspace, and never reads one kept for an environment", async () => {
		const h = host();
		await writeConnection(h, {
			id: "neon",
			provider: "neon",
			status: "verified",
			createdAt: "t",
			credential: { type: "api-key", value: "workspace" },
		});
		// What the migration leaves where an earlier console kept a key for one environment.
		await h.secrets.set(
			"shop",
			"prod",
			"connection:neon",
			JSON.stringify({
				id: "neon",
				provider: "neon",
				scope: { project: "shop", environment: "prod" },
				status: "verified",
				createdAt: "t",
				credential: { type: "api-key", value: "prod-only" },
			}),
		);
		expect((await listConnections(h)).map((c) => c.id)).toEqual(["neon"]);
		expect((await findConnection(h, "neon", "neon"))?.credential).toEqual({
			type: "api-key",
			value: "workspace",
		});
		expect(await findConnection(h, "cloudflare", "neon")).toBeUndefined();
		await deleteConnection(h, "neon");
		expect(await readConnection(h, "neon")).toBeUndefined();
		expect(
			await h.secrets.get("shop", "prod", "connection:neon"),
		).toBeDefined();
	});

	it("views a connection without its credential material", () => {
		expect(
			viewConnection({
				id: "aws:prod",
				provider: "aws",
				name: "prod",
				status: "verified",
				createdAt: "t",
				credential: {
					type: "assume-role",
					region: "us-east-1",
					roleName: "telos-link-prod",
					externalId: "secret",
					accountId: "111111111111",
					roleArn: "arn",
				},
			}),
		).toEqual({
			id: "aws:prod",
			provider: "aws",
			name: "prod",
			status: "verified",
			createdAt: "t",
			credential: { type: "assume-role" },
			aws: {
				region: "us-east-1",
				roleName: "telos-link-prod",
				accountId: "111111111111",
				roleArn: "arn",
			},
		});
		const github = viewConnection({
			id: "github",
			provider: "github",
			status: "verified",
			createdAt: "t",
			credential: {
				type: "github-app",
				app: {
					id: 1,
					slug: "telos-x",
					htmlUrl: "https://github.com/apps/telos-x",
					clientId: "c",
					owner: "org",
					pem: "pem",
					webhookSecret: "w",
					clientSecret: "s",
				},
				installation: { id: 9, account: "org", at: "t" },
			},
		});
		expect(JSON.stringify(github)).not.toMatch(
			/pem|webhookSecret|clientSecret|clientId/u,
		);
		expect(github.github).toEqual({
			app: {
				id: 1,
				slug: "telos-x",
				htmlUrl: "https://github.com/apps/telos-x",
				owner: "org",
			},
			installation: { id: 9, account: "org", at: "t" },
		});
	});
});

describe("migrateConnections", () => {
	it("folds linked accounts, bare API keys with labels, pointer records, and the GitHub App into records, once", async () => {
		const h = host();
		await h.secrets.set(
			"telos-console",
			"accounts",
			"prod",
			JSON.stringify({
				name: "prod",
				region: "us-east-1",
				roleName: "telos-link-prod",
				externalId: "ext",
				createdAt: "2026-01-01T00:00:00.000Z",
				accountId: "222222222222",
				roleArn: "arn:aws:iam::222222222222:role/telos-link-prod",
				verifiedAt: "2026-01-02T00:00:00.000Z",
			}),
		);
		await h.secrets.set("telos-console", "connections", "NeonApiKey", "n1");
		await h.secrets.set("telos-console", "connections", "NeonApiKeyWork", "n2");
		await h.secrets.set("telos-console", "connections", "StripeKey", "custom");
		await h.secrets.set(
			"telos-console",
			"connections",
			"ConnectionsIndex",
			JSON.stringify({ NeonApiKeyWork: "Work account", StripeKey: "Stripe" }),
		);
		await h.secrets.set(
			"telos-console",
			"provider-connections",
			"Connection00",
			JSON.stringify({
				id: "cloudflare:team",
				provider: "cloudflare",
				name: "team",
				label: "Team zone",
				scope: { app: "shop", stage: "prod" },
				status: "verified",
				verifiedAt: "2026-02-01T00:00:00.000Z",
				credential: {
					app: "shop",
					stage: "prod",
					type: "api-key",
					secret: "CloudflareApiTokenTeam",
				},
			}),
		);
		await h.secrets.set("shop", "prod", "CloudflareApiTokenTeam", "cf");
		await h.secrets.set("shop", "prod", "Hook", "app-secret");
		await h.secrets.set(
			"telos-console",
			"github",
			"App",
			JSON.stringify({
				id: 7,
				slug: "telos-x",
				htmlUrl: "https://github.com/apps/telos-x",
				clientId: "cid",
				owner: "org",
				createdAt: "2026-03-01T00:00:00.000Z",
			}),
		);
		await h.secrets.set("telos-console", "github", "PrivateKey", "pem");
		await h.secrets.set("telos-console", "github", "WebhookSecret", "wh");
		await h.secrets.set("telos-console", "github", "ClientSecret", "cs");
		await h.secrets.set(
			"telos-console",
			"github",
			"Installation",
			JSON.stringify({
				id: 42,
				account: "org",
				at: "2026-03-02T00:00:00.000Z",
			}),
		);

		const converted = await migrateConnections(h, () => "now");
		expect([...converted].sort()).toEqual([
			"aws:prod",
			"cloudflare:team",
			"github",
			"neon",
			"neon:work",
		]);
		const workspace = await listConnections(h);
		expect(workspace.map((c) => [c.id, c.status, c.label])).toEqual([
			["aws:prod", "verified", undefined],
			["github", "verified", undefined],
			["neon", "connected", undefined],
			["neon:work", "connected", "Work account"],
		]);
		expect(workspace.find((c) => c.id === "aws:prod")?.credential).toEqual({
			type: "assume-role",
			region: "us-east-1",
			roleName: "telos-link-prod",
			externalId: "ext",
			accountId: "222222222222",
			roleArn: "arn:aws:iam::222222222222:role/telos-link-prod",
		});
		expect(workspace.find((c) => c.id === "neon:work")?.credential).toEqual({
			type: "api-key",
			value: "n2",
		});
		expect(workspace.find((c) => c.id === "github")?.credential).toMatchObject({
			type: "github-app",
			app: {
				id: 7,
				slug: "telos-x",
				pem: "pem",
				webhookSecret: "wh",
				clientSecret: "cs",
			},
			installation: { id: 42, account: "org" },
		});
		const scoped = await h.secrets.get(
			"shop",
			"prod",
			"connection:cloudflare:team",
		);
		expect([JSON.parse(scoped ?? "null")]).toEqual([
			{
				id: "cloudflare:team",
				provider: "cloudflare",
				name: "team",
				label: "Team zone",
				scope: { project: "shop", environment: "prod" },
				status: "verified",
				createdAt: "2026-02-01T00:00:00.000Z",
				verifiedAt: "2026-02-01T00:00:00.000Z",
				credential: { type: "api-key", value: "cf" },
			},
		]);
		// Legacy entries are gone; custom shared secrets and app secrets stay where they were.
		expect(await h.secrets.list("telos-console", "accounts")).toEqual([]);
		expect(
			await h.secrets.list("telos-console", "provider-connections"),
		).toEqual([]);
		expect(await h.secrets.list("telos-console", "github")).toEqual([]);
		expect(await h.secrets.list("telos-console", "connections")).toEqual([
			"ConnectionsIndex",
			"StripeKey",
			"connection:aws:prod",
			"connection:github",
			"connection:neon",
			"connection:neon:work",
		]);
		expect(
			await h.secrets.get("telos-console", "connections", "ConnectionsIndex"),
		).toBe(JSON.stringify({ StripeKey: "Stripe" }));
		expect(await h.secrets.list("shop", "prod")).toEqual([
			"Hook",
			"connection:cloudflare:team",
		]);
		expect(await migrateConnections(h)).toEqual([]);
	});
});

describe("writing a connection record", () => {
	const role = {
		type: "assume-role",
		region: "us-east-1",
		roleName: "telos-link-prod",
		externalId: "ext",
	} as const;

	it("takes a verified or connected connection only with its complete credential", async () => {
		const h = host();
		await writeConnection(h, {
			id: "aws:prod",
			provider: "aws",
			status: "pending",
			createdAt: "t",
			credential: role,
		});
		// @ts-expect-error A verified AWS connection names the role it was verified against.
		const unverified: NewConnection = {
			id: "aws:prod",
			provider: "aws",
			status: "verified",
			createdAt: "t",
			credential: role,
		};
		// @ts-expect-error A connected GitHub connection holds its App.
		const appless: NewConnection = {
			id: "github",
			provider: "github",
			status: "connected",
			createdAt: "t",
			credential: { type: "github-app", setupState: "s" },
		};
		expect([unverified, appless].map(writableConnection)).toEqual([
			undefined,
			undefined,
		]);
		expect((await readConnection(h, "aws:prod"))?.status).toBe("pending");
	});

	it("writes a record read again only when its status and credential agree", () => {
		const verified = {
			id: "aws:prod",
			provider: "aws",
			status: "verified",
			createdAt: "t",
			credential: { ...role, roleArn: "arn:aws:iam::2:role/telos-link-prod" },
		} as const;
		expect(writableConnection(verified)).toBe(verified);
		expect(
			writableConnection({ ...verified, credential: role }),
		).toBeUndefined();
		expect(
			writableConnection({ ...verified, status: "failed", credential: role }),
		).toBeDefined();
		expect(
			writableConnection({
				id: "github",
				provider: "github",
				status: "connected",
				createdAt: "t",
				credential: { type: "github-app" },
			}),
		).toBeUndefined();
	});

	it("migrates a link marked verified with no role as failed, saying so", async () => {
		const h = host();
		await h.secrets.set(
			"telos-console",
			"accounts",
			"old",
			JSON.stringify({
				name: "old",
				region: "us-east-1",
				roleName: "telos-link-old",
				externalId: "ext",
				createdAt: "2026-01-01T00:00:00.000Z",
				verifiedAt: "2026-01-02T00:00:00.000Z",
			}),
		);
		await migrateConnections(h);
		expect(await readConnection(h, "aws:old")).toMatchObject({
			status: "failed",
			lastError:
				"It was marked verified but names no role to assume. Link it again.",
		});
	});
});

describe("reading a connection record", () => {
	const stored = (h: Host, id: string, record: unknown) =>
		h.secrets.set(
			"telos-console",
			"connections",
			connectionKey(id),
			typeof record === "string" ? record : JSON.stringify(record),
		);
	const role = {
		type: "assume-role",
		region: "us-east-2",
		roleName: "telos-link-prod",
		externalId: "x",
	};

	it("reads a record whose provider, credential, and status fit as stored, and uses it", async () => {
		const h = host();
		const verified = {
			id: "aws:prod",
			provider: "aws",
			name: "prod",
			status: "verified",
			createdAt: "t",
			credential: {
				...role,
				accountId: "222222222222",
				roleArn: "arn:aws:iam::222222222222:role/telos-link-prod",
			},
		};
		await stored(h, "aws:prod", verified);
		const read = await readConnection(h, "aws:prod");
		expect(read).toEqual(verified);
		expect(usableConnection(read)).toEqual(verified);
		// A pending link is a connection, but nothing deploys with it yet.
		await stored(h, "aws:next", {
			...verified,
			id: "aws:next",
			status: "pending",
			credential: role,
		});
		const pending = await readConnection(h, "aws:next");
		expect(pending?.status).toBe("pending");
		expect(usableConnection(pending)).toBeUndefined();
		// An API key needs no verifying.
		await stored(h, "neon", {
			id: "neon",
			provider: "neon",
			status: "connected",
			createdAt: "t",
			credential: { type: "api-key", value: "k" },
		});
		expect(
			usableConnection(await readConnection(h, "neon"))?.credential,
		).toEqual({ type: "api-key", value: "k" });
	});

	it("uses a GitHub connection only once its App is registered, installed or not", async () => {
		const h = host();
		const app = {
			id: 1,
			slug: "telos",
			htmlUrl: "https://github.com/apps/telos",
			clientId: "c",
			owner: "o",
			pem: "pem",
			webhookSecret: "w",
			clientSecret: "s",
		};
		await stored(h, "github", {
			id: "github",
			provider: "github",
			status: "connected",
			createdAt: "t",
			credential: { type: "github-app", app },
		});
		const usable = usableConnection(await readConnection(h, "github"));
		expect(usable?.provider === "github" && usable.credential.app).toEqual(app);
		// A record that claims to be connected but holds no App mints nothing.
		await stored(h, "github", {
			id: "github",
			provider: "github",
			status: "verified",
			createdAt: "t",
			credential: {
				type: "github-app",
				installation: { id: 7, account: "o", at: "t" },
			},
		});
		expect(usableConnection(await readConnection(h, "github"))).toBeUndefined();
	});

	it("reads a contradictory record as an invalid one that says why, and never uses it", async () => {
		const h = host();
		await stored(h, "aws:prod", {
			id: "aws:prod",
			provider: "aws",
			name: "prod",
			status: "verified",
			createdAt: "t",
			credential: role,
		});
		await stored(h, "aws:key", {
			id: "aws:key",
			provider: "aws",
			status: "connected",
			createdAt: "t",
			credential: { type: "api-key", value: "k" },
		});
		await stored(h, "neon", {
			id: "neon",
			provider: "neon",
			status: "verified",
			createdAt: "t",
			credential: role,
		});
		await stored(h, "fly", {
			id: "fly",
			provider: "fly",
			status: "connected",
			createdAt: "t",
			credential: { type: "api-key", value: "k" },
		});
		await stored(h, "cloudflare", "{not json");
		const all = await listConnections(h);
		expect(all.map((c) => [c.id, c.status])).toEqual([
			["aws:key", "invalid"],
			["aws:prod", "invalid"],
			["cloudflare", "invalid"],
			["fly", "invalid"],
			["neon", "invalid"],
		]);
		for (const connection of all) {
			expect(usableConnection(connection)).toBeUndefined();
			expect(viewConnection(connection)).toMatchObject({
				status: "invalid",
				credential: { type: "invalid" },
			});
		}
		const problem = (id: string) => {
			const found = all.find((c) => c.id === id);
			return found?.status === "invalid" ? found.problem : undefined;
		};
		expect(problem("aws:prod")).toBe(
			"It is marked verified but names no role to assume.",
		);
		expect(problem("aws:key")).toBe(
			'AWS connections hold a linked role, but this one holds "api-key".',
		);
		expect(problem("neon")).toBe(
			'Neon connections hold an API key, but this one holds "assume-role".',
		);
		expect(problem("fly")).toBe('"fly" is not a provider Telos connects to.');
		expect(problem("cloudflare")).toBe("The record cannot be read.");
		// Found by the provider it names, still unusable; the stored JSON is not changed.
		expect((await findConnection(h, "aws", "prod"))?.status).toBe("invalid");
		expect(
			JSON.parse(
				(await h.secrets.get(
					"telos-console",
					"connections",
					connectionKey("aws:prod"),
				)) ?? "",
			).status,
		).toBe("verified");
	});
});
