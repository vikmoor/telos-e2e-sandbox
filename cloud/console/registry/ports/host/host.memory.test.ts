import type { ManagedInstance, PreviewRecord } from "telos/platform";
import { expect, it } from "vitest";
import { memoryHost } from "./host.memory.ts";

const ready: ManagedInstance = {
	source: "telos",
	generation: "g1",
	kind: "database",
	name: "Shop",
	owner: { kind: "environment", name: "prod" },
	provider: { neon: {} },
	status: "ready",
	createdAt: "2026-11-17T00:00:00.000Z",
	updatedAt: "2026-11-17T00:00:00.000Z",
};

it("writes and deletes a resource record only while it is the one expected", async () => {
	const host = memoryHost();
	expect(
		await host.records.putResourceIfUnchanged("shop", ready, undefined),
	).toBe(true);
	expect(
		await host.records.putResourceIfUnchanged("shop", ready, undefined),
	).toBe(false);
	const claim = {
		id: "job-1",
		at: "2026-11-17T00:00:00.000Z",
		by: "job",
	} as const;
	const destroying: ManagedInstance = {
		...ready,
		status: "destroying",
		claim,
	};
	// Of two claims made from the same read, one wins.
	const claims = await Promise.all([
		host.records.putResourceIfUnchanged("shop", destroying, ready),
		host.records.putResourceIfUnchanged(
			"shop",
			{ ...ready, status: "provisioning", claim },
			ready,
		),
	]);
	expect(claims.filter(Boolean)).toHaveLength(1);
	const [held] = await host.records.listResources("shop");
	expect(await host.records.deleteResourceIfUnchanged("shop", ready)).toBe(
		false,
	);
	expect(
		held && (await host.records.deleteResourceIfUnchanged("shop", held)),
	).toBe(true);
	expect(await host.records.listResources("shop")).toEqual([]);
});

it("writes and deletes a preview record only while it is the one expected", async () => {
	const host = memoryHost();
	const created: PreviewRecord = {
		name: "pr-7",
		environment: "production",
		origin: "pr",
		number: 7,
		createdAt: "2026-11-17T00:00:00.000Z",
		expiresAt: "2026-11-24T00:00:00.000Z",
		resources: [],
	};
	// Of two first writes with different bases, one wins.
	const firsts = await Promise.all([
		host.records.putPreviewIfUnchanged("shop", created, undefined),
		host.records.putPreviewIfUnchanged(
			"shop",
			{ ...created, environment: "staging" },
			undefined,
		),
	]);
	expect(firsts).toEqual([true, false]);
	const renewed: PreviewRecord = {
		...created,
		deployedAt: "2026-11-18T00:00:00.000Z",
	};
	expect(
		await host.records.putPreviewIfUnchanged("shop", renewed, created),
	).toBe(true);
	expect(
		await host.records.putPreviewIfUnchanged("shop", created, created),
	).toBe(false);
	expect(await host.records.deletePreviewIfUnchanged("shop", created)).toBe(
		false,
	);
	expect(await host.records.deletePreviewIfUnchanged("shop", renewed)).toBe(
		true,
	);
	expect(await host.records.getPreview("shop", "pr-7")).toBeUndefined();
});
