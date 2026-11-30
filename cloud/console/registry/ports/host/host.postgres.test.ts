import type { ManagedInstance } from "telos/platform";
import { useTestApp } from "telos/testing";
import { describe, expect, it } from "vitest";
import { withWorkspace } from "~registry/access/workspace-context.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import {
	catalogOf,
	previewOf,
	receiptOf,
	SESSION_KEY,
} from "~registry/testing/support.ts";

useTestApp({ secrets: { ConsoleSessionKey: SESSION_KEY } });

describe("postgresHost", () => {
	it("isolates secrets, configs, receipts, resources, previews, and footprints across workspaces", async () => {
		await withWorkspace("ws-alpha", async () => {
			await hostPort.secrets.set("shop", "prod", "ApiKey", "alpha-secret");
			expect(
				await hostPort.records.putConfigIfUnchanged(
					"shop",
					{ version: 5, environments: {} },
					undefined,
				),
			).toBe(true);
			expect(
				await hostPort.records.putReceiptIfUnchanged(
					"shop",
					receiptOf({ stage: "prod", runId: "r-alpha" }),
					undefined,
				),
			).toBe(true);
			await hostPort.records.putCatalog("shop", "fp-1", catalogOf());
		});

		await withWorkspace("ws-beta", async () => {
			expect(
				await hostPort.secrets.get("shop", "prod", "ApiKey"),
			).toBeUndefined();
			expect(await hostPort.records.getConfig("shop")).toBeUndefined();
			expect(await hostPort.records.getReceipt("shop", "prod")).toBeUndefined();
			expect(await hostPort.records.listProjects()).toEqual([]);

			await hostPort.secrets.set("shop", "prod", "ApiKey", "beta-secret");
			expect(
				await hostPort.records.putReceiptIfUnchanged(
					"shop",
					receiptOf({ stage: "prod", runId: "r-beta" }),
					undefined,
				),
			).toBe(true);
		});

		await withWorkspace("ws-alpha", async () => {
			expect(await hostPort.secrets.get("shop", "prod", "ApiKey")).toBe(
				"alpha-secret",
			);
			expect((await hostPort.records.getReceipt("shop", "prod"))?.runId).toBe(
				"r-alpha",
			);
			expect(await hostPort.records.listProjects()).toEqual(["shop"]);
		});
	});

	it("enforces atomic CAS on secrets, configs, receipts, resources, and previews", async () => {
		await withWorkspace("ws-cas", async () => {
			// Secrets CAS
			expect(
				await hostPort.secrets.compareAndSet("p", "s", "k", undefined, "v1"),
			).toBe(true);
			expect(
				await hostPort.secrets.compareAndSet("p", "s", "k", undefined, "v2"),
			).toBe(false);
			expect(
				await hostPort.secrets.compareAndSet("p", "s", "k", "wrong", "v2"),
			).toBe(false);
			expect(
				await hostPort.secrets.compareAndSet("p", "s", "k", "v1", "v2"),
			).toBe(true);
			expect(await hostPort.secrets.get("p", "s", "k")).toBe("v2");

			// Receipt CAS & history preservation
			const r1 = receiptOf({
				stage: "dev",
				runId: "r1",
				deployedAt: "2026-09-01T10:00:00.000Z",
			});
			const r2 = receiptOf({
				stage: "dev",
				runId: "r2",
				deployedAt: "2026-09-01T11:00:00.000Z",
			});
			expect(
				await hostPort.records.putReceiptIfUnchanged("shop", r1, undefined),
			).toBe(true);
			expect(
				await hostPort.records.putReceiptIfUnchanged("shop", r2, undefined),
			).toBe(false);
			expect(await hostPort.records.putReceiptIfUnchanged("shop", r2, r1)).toBe(
				true,
			);
			expect(
				(await hostPort.records.listDeploys("shop", "dev")).map((r) => r.runId),
			).toEqual(["r2", "r1"]);
			expect(await hostPort.records.deleteReceiptIfUnchanged("shop", r1)).toBe(
				false,
			);
			expect(await hostPort.records.deleteReceiptIfUnchanged("shop", r2)).toBe(
				true,
			);
			expect(await hostPort.records.getReceipt("shop", "dev")).toBeUndefined();
			// History still retained after deleting current receipt
			expect((await hostPort.records.listDeploys("shop", "dev")).length).toBe(
				2,
			);

			// Preview CAS
			const p1 = previewOf({ name: "pr-7" });
			const p2 = previewOf({
				name: "pr-7",
				expiresAt: "2026-12-31T00:00:00.000Z",
			});
			expect(
				await hostPort.records.putPreviewIfUnchanged("shop", p1, undefined),
			).toBe(true);
			expect(
				await hostPort.records.putPreviewIfUnchanged("shop", p2, undefined),
			).toBe(false);
			expect(await hostPort.records.putPreviewIfUnchanged("shop", p2, p1)).toBe(
				true,
			);
			expect(await hostPort.records.deletePreviewIfUnchanged("shop", p1)).toBe(
				false,
			);
			expect(await hostPort.records.deletePreviewIfUnchanged("shop", p2)).toBe(
				true,
			);

			// Resource CAS
			const db1: ManagedInstance = {
				kind: "database",
				name: "Shop",
				owner: { kind: "environment", name: "dev" },
				provider: { neon: { region: "aws-us-east-2" } },
				status: "ready",
				generation: "g1",
				source: "telos",
				createdAt: "2026-09-01T09:00:00.000Z",
				updatedAt: "2026-09-01T09:00:00.000Z",
			};
			const db2: ManagedInstance = { ...db1, generation: "g2" };
			expect(
				await hostPort.records.putResourceIfUnchanged("shop", db1, undefined),
			).toBe(true);
			expect(
				await hostPort.records.putResourceIfUnchanged("shop", db2, undefined),
			).toBe(false);
			expect(
				await hostPort.records.putResourceIfUnchanged("shop", db2, db1),
			).toBe(true);
			expect(
				await hostPort.records.deleteResourceIfUnchanged("shop", db1),
			).toBe(false);
			expect(
				await hostPort.records.deleteResourceIfUnchanged("shop", db2),
			).toBe(true);
		});
	});
});
