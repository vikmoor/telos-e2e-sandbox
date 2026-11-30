import type { PreviewRecord } from "telos/platform";
import { putStoredReceipt, withFixtures } from "telos/platform/fixtures";
import { describe, expect, it } from "vitest";
import type { AwsClients, Sender } from "./clients.ts";
import {
	awsHost,
	connectAwsHost,
	defaultBucketName,
	renderAwsHost,
} from "./host.ts";

/** In-memory AWS: dispatches on command class name, records every call. */
function fakeAws(
	seed: {
		readonly account?: string;
		readonly bucketExists?: boolean;
		readonly keyExists?: boolean;
	} = {},
) {
	const calls: string[] = [];
	const objects = new Map<string, string>();
	const etags = new Map<string, string>();
	const puts = new Map<string, Record<string, unknown>[]>();
	/** Run once before the next PutObject, to simulate a concurrent writer. */
	const beforePut: (() => void)[] = [];
	/**
	 * How the next PutObjects answer as the SDK's retry of them: `committed`,
	 * an earlier attempt committed with its answer lost and the retry's
	 * precondition failed against that very write; `refused`, the retry's
	 * precondition failed and nothing was written.
	 */
	const retried: ("committed" | "refused")[] = [];
	let version = 0;
	const putObject = (key: string, body: string) => {
		objects.set(key, body);
		etags.set(key, `"etag-${++version}"`);
	};
	let bucketExists = seed.bucketExists ?? false;
	let keyExists = seed.keyExists ?? false;
	const error = (name: string) => Object.assign(new Error(name), { name });
	const sender = (
		handlers: Record<string, (input: Record<string, unknown>) => unknown>,
	): Sender => ({
		send: async (command: {
			constructor: { name: string };
			input: Record<string, unknown>;
		}) => {
			calls.push(command.constructor.name);
			const handler = handlers[command.constructor.name];
			if (!handler) throw new Error(`unhandled ${command.constructor.name}`);
			return handler(command.input);
		},
	});
	const clients: AwsClients = {
		iam: sender({}),
		sts: sender({
			GetCallerIdentityCommand: () => ({
				Account: seed.account ?? "123456789012",
				Arn: "arn:aws:iam::123456789012:user/dev",
			}),
		}),
		s3: sender({
			HeadBucketCommand: () => {
				if (!bucketExists) throw error("NotFound");
				return {};
			},
			CreateBucketCommand: () => {
				bucketExists = true;
				return {};
			},
			PutPublicAccessBlockCommand: () => ({}),
			PutBucketVersioningCommand: () => ({}),
			DeleteObjectCommand: (input) => {
				if (
					input.IfMatch !== undefined &&
					input.IfMatch !== etags.get(String(input.Key))
				)
					throw error("PreconditionFailed");
				objects.delete(String(input.Key));
				etags.delete(String(input.Key));
				return {};
			},
			PutObjectCommand: (input) => {
				beforePut.shift()?.();
				const retry = retried.shift();
				const lost = () =>
					Object.assign(error("PreconditionFailed"), {
						$metadata: { httpStatusCode: 412, attempts: 2 },
					});
				if (retry === "refused") throw lost();
				const key = String(input.Key);
				puts.set(key, [...(puts.get(key) ?? []), input]);
				const current = etags.get(key);
				if (input.IfNoneMatch === "*" && current !== undefined)
					throw error("PreconditionFailed");
				if (input.IfMatch !== undefined && input.IfMatch !== current)
					throw error("PreconditionFailed");
				putObject(key, String(input.Body));
				if (retry === "committed") throw lost();
				return {};
			},
			GetObjectCommand: (input) => {
				const body = objects.get(String(input.Key));
				if (body === undefined) throw error("NoSuchKey");
				return {
					Body: { transformToString: async () => body },
					ETag: etags.get(String(input.Key)),
				};
			},
			ListObjectsV2Command: (input) => {
				const prefix = String(input.Prefix ?? "");
				const matching = [...objects.keys()].filter((key) =>
					key.startsWith(prefix),
				);
				if (!input.Delimiter)
					return { Contents: matching.sort().map((Key) => ({ Key })) };
				const common = new Set<string>();
				for (const key of matching) {
					const rest = key.slice(prefix.length);
					const slash = rest.indexOf("/");
					if (slash !== -1) common.add(`${prefix}${rest.slice(0, slash + 1)}`);
				}
				return {
					CommonPrefixes: [...common].sort().map((Prefix) => ({ Prefix })),
				};
			},
		}),
		kms: sender({
			DescribeKeyCommand: () => {
				if (!keyExists) throw error("NotFoundException");
				return {};
			},
			CreateKeyCommand: () => ({ KeyMetadata: { KeyId: "key-1" } }),
			CreateAliasCommand: () => {
				keyExists = true;
				return {};
			},
		}),
	};
	return { clients, calls, objects, puts, beforePut, retried, putObject };
}

describe("connectAwsHost", () => {
	it("creates the bucket and key on a fresh account and nothing on a rerun", async () => {
		const fake = fakeAws();
		const first = await connectAwsHost({
			region: "us-east-2",
			clients: fake.clients,
		});
		expect(first.bucket).toBe(defaultBucketName("123456789012", "us-east-2"));
		expect(first.steps).toEqual([
			{ name: "bucket telos-123456789012-us-east-2", created: true },
			{ name: "kms key alias/telos", created: true },
		]);
		expect(fake.calls).toContain("PutPublicAccessBlockCommand");
		expect(fake.calls).toContain("PutBucketVersioningCommand");
		fake.calls.length = 0;
		const second = await connectAwsHost({
			region: "us-east-2",
			clients: fake.clients,
		});
		expect(second.steps.every((step) => !step.created)).toBe(true);
		expect(fake.calls).not.toContain("CreateBucketCommand");
		expect(fake.calls).not.toContain("CreateKeyCommand");
	});

	it("renders the host expression with only the non-default fields", () => {
		const expression = renderAwsHost({
			account: "123456789012",
			region: "us-east-2",
			bucket: "telos-123456789012-us-east-2",
			kmsAlias: "alias/telos",
			profile: "dev",
		});
		expect(expression).toBe(
			'awsHost({ account: "123456789012", region: "us-east-2", profile: "dev" })',
		);
	});
});

describe("awsHost", () => {
	const fake = fakeAws({ bucketExists: true, keyExists: true });
	// With the writes tests set records up with, built on the host's conditional writes.
	const host = withFixtures(
		awsHost({
			account: "123456789012",
			region: "us-east-2",
			clients: fake.clients,
		}),
	);

	it("keeps each stage's secrets in one KMS-encrypted object under the bucket", async () => {
		await host.secrets.set("shop", "prod", "Hook", "v1");
		await host.secrets.set("shop", "prod", "Hook", "v2");
		await host.secrets.set("shop", "staging", "Other", "x");
		expect(
			JSON.parse(fake.objects.get("secrets/shop/prod.json") ?? ""),
		).toEqual({ version: 1, secrets: { Hook: "v2" } });
		expect(await host.secrets.list("shop", "prod")).toEqual(["Hook"]);
		expect(await host.secrets.get("shop", "prod", "Hook")).toBe("v2");
		expect(await host.secrets.get("shop", "prod", "Missing")).toBeUndefined();
		expect(await host.secrets.get("shop", "nope", "Hook")).toBeUndefined();
		await host.secrets.unset("shop", "prod", "Hook");
		expect(await host.secrets.list("shop", "prod")).toEqual([]);
		// The last secret takes the object with it, and removing from nothing writes nothing.
		expect(fake.objects.has("secrets/shop/prod.json")).toBe(false);
		await host.secrets.unset("shop", "never", "Hook");
		expect(fake.objects.has("secrets/shop/never.json")).toBe(false);
		const [first, ...rest] = fake.puts.get("secrets/shop/prod.json") ?? [];
		expect(first).toMatchObject({
			ServerSideEncryption: "aws:kms",
			SSEKMSKeyId: "alias/telos",
			IfNoneMatch: "*",
		});
		for (const put of rest) expect(put).toHaveProperty("IfMatch");
	});

	it("retries a secret write that lost a race instead of overwriting the other change", async () => {
		await host.secrets.set("shop", "dev", "A", "1");
		fake.beforePut.push(() =>
			fake.putObject(
				"secrets/shop/dev.json",
				JSON.stringify({ version: 1, secrets: { A: "1", B: "2" } }),
			),
		);
		await host.secrets.set("shop", "dev", "C", "3");
		expect(await host.secrets.list("shop", "dev")).toEqual(["A", "B", "C"]);
	});

	it("claims a resource record only while it is the one read, by its ETag", async () => {
		const key = "resources/shop/prod/database.Shop.json";
		const ready = {
			kind: "database" as const,
			name: "Shop",
			owner: { kind: "environment" as const, name: "prod" },
			provider: { neon: {} },
			status: "ready" as const,
			generation: "g1",
			source: "telos" as const,
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		};
		const provisioning = {
			...ready,
			status: "provisioning" as const,
			claim: {
				id: "job-1",
				at: "2026-01-02T00:00:00.000Z",
				by: "job" as const,
			},
			updatedAt: "2026-01-02T00:00:00.000Z",
		};
		// A first write only while there is no record.
		expect(
			await host.records.putResourceIfUnchanged("shop", ready, undefined),
		).toBe(true);
		expect(fake.puts.get(key)?.at(-1)).toMatchObject({ IfNoneMatch: "*" });
		expect(
			await host.records.putResourceIfUnchanged("shop", ready, undefined),
		).toBe(false);
		// Another writer changes the object between the read and the write: the ETag refuses it.
		fake.beforePut.push(() => fake.putObject(key, fake.objects.get(key) ?? ""));
		expect(
			await host.records.putResourceIfUnchanged("shop", provisioning, ready),
		).toBe(false);
		expect(
			await host.records.putResourceIfUnchanged("shop", provisioning, ready),
		).toBe(true);
		expect(await host.records.deleteResourceIfUnchanged("shop", ready)).toBe(
			false,
		);
		expect(
			await host.records.deleteResourceIfUnchanged("shop", provisioning),
		).toBe(true);
		expect(fake.objects.has(key)).toBe(false);
		expect(
			await host.records.deleteResourceIfUnchanged("shop", provisioning),
		).toBe(false);
	});

	it("reports a resource record its own retried write committed as written, and only that", async () => {
		const ready = {
			kind: "database" as const,
			name: "Shop",
			owner: { kind: "environment" as const, name: "prod" },
			provider: { neon: {} },
			status: "ready" as const,
			generation: "g1",
			source: "telos" as const,
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		};
		fake.retried.push("committed");
		expect(
			await host.records.putResourceIfUnchanged("retry", ready, undefined),
		).toBe(true);
		// A retry whose condition failed with nothing of its own stored is refused.
		const key = "resources/retry/prod/database.Shop.json";
		fake.retried.push("refused");
		expect(
			await host.records.putResourceIfUnchanged(
				"retry",
				{ ...ready, generation: "g2" },
				ready,
			),
		).toBe(false);
		expect(fake.objects.get(key)).toContain('"g1"');
		expect(await host.records.deleteResourceIfUnchanged("retry", ready)).toBe(
			true,
		);
	});

	it("writes a preview record only while it is the one read, by its ETag", async () => {
		const key = "previews/shop/pr-7.json";
		const created: PreviewRecord = {
			name: "pr-7",
			environment: "production",
			origin: "pr",
			number: 7,
			createdAt: "2026-01-01T00:00:00.000Z",
			expiresAt: "2026-01-08T00:00:00.000Z",
			resources: [],
		};
		const other: PreviewRecord = { ...created, environment: "staging" };
		const deployed: PreviewRecord = {
			...created,
			deployedAt: "2026-01-02T00:00:00.000Z",
		};
		// Created only while there is none: of two first writes, one wins.
		expect(
			await host.records.putPreviewIfUnchanged("shop", created, undefined),
		).toBe(true);
		expect(fake.puts.get(key)?.at(-1)).toMatchObject({ IfNoneMatch: "*" });
		expect(
			await host.records.putPreviewIfUnchanged("shop", other, undefined),
		).toBe(false);
		expect(await host.records.getPreview("shop", "pr-7")).toEqual(created);
		// Another writer changes the object between the read and the write: the ETag refuses it.
		fake.beforePut.push(() => fake.putObject(key, fake.objects.get(key) ?? ""));
		expect(
			await host.records.putPreviewIfUnchanged("shop", deployed, created),
		).toBe(false);
		expect(
			await host.records.putPreviewIfUnchanged("shop", deployed, created),
		).toBe(true);
		expect(fake.puts.get(key)?.at(-1)?.IfMatch).toMatch(/^"etag-/u);
		expect(await host.records.deletePreviewIfUnchanged("shop", created)).toBe(
			false,
		);
		expect(await host.records.deletePreviewIfUnchanged("shop", deployed)).toBe(
			true,
		);
		expect(fake.objects.has(key)).toBe(false);
		expect(await host.records.deletePreviewIfUnchanged("shop", deployed)).toBe(
			false,
		);
	});

	it("stores receipts and catalogs under the bucket", async () => {
		const receipt = {
			version: 1 as const,
			application: "shop",
			stage: "prod",
			target: { kind: "environment", name: "prod" } as const,
			provider: "aws",
			deployedAt: "2026-01-01T00:00:00.000Z",
			catalogFingerprint: "f",
			runtimes: [],
			databases: [],
			webApps: [],
		};
		await putStoredReceipt(host.records, "shop", receipt);
		await host.records.putCatalog("shop", "f", { hello: true });
		expect(
			[...fake.objects.keys()]
				.filter((key) => !key.startsWith("secrets/"))
				.sort(),
		).toEqual([
			"catalogs/shop/f.json",
			"receipts/shop/prod/2026-01-01T00:00:00.000Z.json",
			"receipts/shop/prod/latest.json",
		]);
		expect(await host.records.getReceipt("shop", "prod")).toEqual(receipt);
		expect(await host.records.getReceipt("shop", "nope")).toBeUndefined();
		await putStoredReceipt(host.records, "shop", {
			...receipt,
			stage: "pr-7",
			target: { kind: "environment", name: "pr-7" },
		});
		await putStoredReceipt(host.records, "other", {
			...receipt,
			stage: "prod",
		});
		expect(
			(await host.records.listReceipts("shop")).map((entry) => entry.stage),
		).toEqual(["pr-7", "prod"]);
		expect(await host.records.listProjects()).toEqual(["other", "shop"]);
		// A project that never deployed is still listed by what it holds.
		await host.records.putResource("tools", {
			kind: "database",
			name: "Ledger",
			owner: { kind: "environment", name: "main" },
			provider: { neon: {} },
			status: "ready",
			generation: "g1",
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		});
		// Not a shape Telos writes: a pull request's origin without its number is refused.
		await host.records.putPreview("blog", {
			name: "pr-1",
			environment: "main",
			origin: "pr",
			createdAt: "2026-01-01T00:00:00.000Z",
			expiresAt: "2026-01-08T00:00:00.000Z",
			resources: [],
		} as unknown as PreviewRecord);
		await expect(host.records.getPreview("blog", "pr-1")).rejects.toThrow(
			/its origin is not/u,
		);
		await expect(host.records.listPreviews("blog")).rejects.toThrow(
			/its origin is not/u,
		);
		await host.records.putConfig("notes", { version: 5, environments: {} });
		expect(await host.records.listProjects()).toEqual([
			"blog",
			"notes",
			"other",
			"shop",
			"tools",
		]);
		await host.records.deleteResource("tools", "main", "database", "Ledger");
		expect(await host.records.getCatalog("shop", "f")).toEqual({ hello: true });
		expect(await host.records.getCatalog("shop", "nope")).toBeUndefined();
		await putStoredReceipt(host.records, "shop", {
			...receipt,
			deployedAt: "2026-02-01T00:00:00.000Z",
		});
		expect(
			(await host.records.listDeploys("shop", "prod")).map((r) => r.deployedAt),
		).toEqual(["2026-02-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"]);
		// Published only over the receipt expected, and removed only while it is current.
		const current = await host.records.getReceipt("shop", "prod");
		const older = (await host.records.listDeploys("shop", "prod"))[1];
		expect(current && older).toBeTruthy();
		if (!current || !older) return;
		const newer = { ...current, deployedAt: "2026-03-01T00:00:00.000Z" };
		expect(
			await host.records.putReceiptIfUnchanged("shop", newer as never, older),
		).toBe(false);
		expect(
			await host.records.putReceiptIfUnchanged(
				"shop",
				newer as never,
				undefined,
			),
		).toBe(false);
		expect(await host.records.deleteReceiptIfUnchanged("shop", older)).toBe(
			false,
		);
		expect(await host.records.getReceipt("shop", "prod")).toMatchObject({
			deployedAt: "2026-02-01T00:00:00.000Z",
		});
		expect(
			await host.records.putReceiptIfUnchanged("shop", newer as never, current),
		).toBe(true);
		expect(
			(await host.records.listDeploys("shop", "prod")).map((r) => r.deployedAt),
		).toEqual([
			"2026-03-01T00:00:00.000Z",
			"2026-02-01T00:00:00.000Z",
			"2026-01-01T00:00:00.000Z",
		]);
		const latest = await host.records.getReceipt("shop", "prod");
		if (!latest) throw new Error("no receipt");
		expect(await host.records.deleteReceiptIfUnchanged("shop", latest)).toBe(
			true,
		);
		expect(await host.records.getReceipt("shop", "prod")).toBeUndefined();
		// Already gone: what was expected is not current, and nothing else is.
		expect(await host.records.deleteReceiptIfUnchanged("shop", latest)).toBe(
			true,
		);
		expect(
			(await host.records.listReceipts("shop")).map((entry) => entry.stage),
		).toEqual(["pr-7"]);
	});

	it("points Pulumi at S3 state with a KMS secrets provider", async () => {
		expect(await host.state("shop", "prod")).toMatchObject({
			backendUrl:
				"s3://telos-123456789012-us-east-2/state/shop/prod?region=us-east-2",
			secretsProvider: "awskms://alias/telos?region=us-east-2",
			env: { AWS_REGION: "us-east-2" },
		});
	});

	it("checks identity, bucket, and key", async () => {
		expect((await host.check()).map((check) => [check.name, check.ok])).toEqual(
			[
				["credentials", true],
				["state bucket", true],
				["kms key", true],
			],
		);
		const wrong = awsHost({
			account: "999",
			region: "us-east-2",
			clients: fake.clients,
		});
		expect((await wrong.check())[0]).toMatchObject({
			name: "credentials",
			ok: false,
		});
	});
});

it("atomically claims a secret and rejects stale configuration writers", async () => {
	const fake = fakeAws({ bucketExists: true, keyExists: true });
	const host = awsHost({
		account: "123456789012",
		region: "us-east-2",
		clients: fake.clients,
	});
	const results = await Promise.all([
		host.secrets.compareAndSet("console", "worker", "lease", undefined, "one"),
		host.secrets.compareAndSet("console", "worker", "lease", undefined, "two"),
	]);
	expect(results.filter(Boolean)).toHaveLength(1);
	expect(
		await host.secrets.compareAndSet(
			"console",
			"worker",
			"lease",
			"stale",
			"three",
		),
	).toBe(false);
	const original = { version: 5 as const, environments: {} };
	expect(
		await host.records.putConfigIfUnchanged?.("shop", original, undefined),
	).toBe(true);
	const next = { ...original, updatedAt: "2026-01-01T00:00:00Z" };
	fake.beforePut.push(() =>
		fake.putObject(
			"config/shop/current.json",
			JSON.stringify({ ...original, updatedAt: "concurrent" }),
		),
	);
	expect(
		await host.records.putConfigIfUnchanged?.("shop", next, original),
	).toBe(false);
	expect((await host.records.getConfig("shop"))?.updatedAt).toBe("concurrent");
});
