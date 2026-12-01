import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApplicationCatalog } from "@telos/compiler";
import {
	accessDrift,
	accessOf,
	type BuildManifest,
	type Provider,
	type ResourceInstanceRef,
	type ResourceKind,
	type Target,
} from "telos/platform";
import { expect, it, vi } from "vitest";
import {
	deployStage,
	destroyResource,
	destroyStage,
	localHost,
	provisionResource,
	type ResourceRunner,
} from "./index.ts";

const base = { kind: "environment", name: "prod" } as const;
const preview = { kind: "preview", name: "pr-2", environment: "prod" } as const;
const project = "shop";
const aws: Provider = {
	name: "aws",
	supports: ["runtime", "bucket"],
	runtimeResources: ["bucket", "cache"],
	realize: () => ({}),
};
const upstash: Provider = { name: "upstash", supports: ["cache"] };

it("protects deployed resources, provisions isolated preview instances, and tears down only preview-owned resources", async () => {
	const root = mkdtempSync(join(tmpdir(), "telos-managed-data-"));
	try {
		mkdirSync(join(root, ".telos", "gen"), { recursive: true });
		writeFileSync(
			join(root, ".telos", "gen", "manifest.json"),
			JSON.stringify({ app: { name: project } }),
		);
		const host = localHost(root);
		const provision = vi.fn<ResourceRunner["up"]>(async ({ instance }) => ({
			access:
				instance.kind === "bucket"
					? {
							kind: "s3",
							bucket: `${instance.owner.name}-payloads`,
							region: "us-east-1",
							accountId: "123456789012",
						}
					: {
							kind: "upstash",
							url: `https://${instance.owner.name}.upstash.io`,
							token: `${instance.owner.name}-private-token`,
						},
			details: {},
		}));
		const destroy = vi.fn<ResourceRunner["destroy"]>(async () => undefined);
		destroy.mockRejectedValueOnce(new Error("BucketNotEmpty"));
		const runner = { up: provision, destroy };
		const materialize = async (spec: object) =>
			"upstash" in spec ? upstash : aws;
		const config = {
			host,
			environments: {
				prod: {
					provider: aws,
					previews: { data: "fork" as const },
					bindings: {
						buckets: { Files: "Payloads" },
						caches: { Files: "Payloads" },
					},
				},
			},
		};
		const catalog = {
			application: project,
			fingerprint: "data-v1",
			routes: [],
			secrets: [],
		} as unknown as ApplicationCatalog;
		const build: BuildManifest = {
			version: 1,
			application: project,
			catalogFingerprint: "data-v1",
			runtimes: [
				{ name: "application", entry: "index.js", sha256: "test", modules: [] },
			],
			databases: [],
			buckets: [{ name: "Files" }],
			caches: [{ name: "Files" }],
			webApps: [],
		};
		const deploy = (target: Target) =>
			deployStage({
				root,
				target,
				stage: target.name,
				catalog,
				build,
				config,
				runner,
				materialize,
				buildDirectory: root,
				openStack: async () => ({ up: async () => ({ outputs: {} }) }) as never,
			});

		await expect(deploy(base)).rejects.toThrow(
			/bucket Files \(bound to Payloads\)/u,
		);
		for (const kind of ["bucket", "cache"] as const)
			await provisionResource({
				root,
				host,
				project,
				target: base,
				kind,
				name: "Payloads",
				spec:
					kind === "bucket"
						? { aws: { region: "us-east-1" } }
						: { upstash: {} },
				provider: kind === "bucket" ? aws : upstash,
				runner,
				readSecret: async () => undefined,
			});

		const baseReceipt = await deploy(base);
		expect(baseReceipt.buckets?.[0]).toMatchObject({
			name: "Files",
			resource: "Payloads",
			instance: { kind: "bucket", owner: base },
		});
		expect(baseReceipt.caches?.[0]).toMatchObject({
			name: "Files",
			resource: "Payloads",
			instance: { kind: "cache", owner: base },
		});
		await expect(
			destroyResource({
				root,
				host,
				project,
				target: base,
				kind: "bucket",
				name: "Payloads",
				provider: aws,
				runner,
				readSecret: async () => undefined,
			}),
		).rejects.toThrow(/used by the deployed application/u);
		expect(destroy).not.toHaveBeenCalled();

		const previewReceipt = await deploy(preview);
		await deploy(preview);
		expect(provision).toHaveBeenCalledTimes(4);
		expect(
			provision.mock.calls.slice(2).map(([{ instance }]) => instance.forkOf),
		).toEqual([undefined, undefined]);
		expect(
			(await host.records.getPreview(project, preview.name))?.resources,
		).toEqual([
			{ kind: "bucket", name: "Payloads", use: "own", data: "fresh" },
			{ kind: "cache", name: "Payloads", use: "own", data: "fresh" },
		]);
		expect(previewReceipt.buckets?.[0]?.instance?.owner).toEqual(preview);
		expect(previewReceipt.caches?.[0]?.instance?.owner).toEqual(preview);
		const records = await host.records.listResources(project);
		expect(
			accessDrift(previewReceipt, records).map(({ access }) => access),
		).toEqual(["current", "current"]);
		const record = await host.records.getResource(
			project,
			preview.name,
			"cache",
			"Payloads",
		);
		expect(record).toBeDefined();
		if (!record) throw new Error("Missing preview cache.");
		expect(await accessOf(host, project, record)).toMatchObject({
			kind: "upstash",
			token: "pr-2-private-token",
		});
		expect(
			JSON.stringify([records, baseReceipt, previewReceipt]),
		).not.toContain("private-token");

		const removePreview = () =>
			destroyStage({
				root,
				target: preview,
				stage: preview.name,
				config,
				runner,
				materialize,
				openStack: async () =>
					({
						destroy: async () => undefined,
						workspace: { removeStack: async () => undefined },
					}) as never,
			});
		await expect(removePreview()).rejects.toThrow("BucketNotEmpty");
		expect(
			await host.records.getResource(
				project,
				preview.name,
				"bucket",
				"Payloads",
			),
		).toMatchObject({
			status: "failed",
			during: "destroy",
		});
		expect(await accessOf(host, project, record)).toMatchObject({
			kind: "upstash",
		});
		expect(await host.records.getPreview(project, preview.name)).toBeDefined();
		destroy.mockClear();
		await removePreview();
		const refOf = (kind: ResourceKind): ResourceInstanceRef => ({
			kind,
			name: "Payloads",
			owner: preview,
		});
		expect(
			destroy.mock.calls.map(
				([
					{
						instance: { kind, name, owner },
					},
				]) => ({ kind, name, owner }),
			),
		).toEqual([refOf("bucket"), refOf("cache")]);
		expect(
			(await host.records.listResources(project)).map(({ owner }) => owner),
		).toEqual([base, base]);
		expect(await accessOf(host, project, record)).toBeUndefined();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
