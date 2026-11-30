import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { buildSandboxDescriptor, renderSandboxHtml } from "@telos/compiler";
import { describe, expect, it } from "vitest";

const shopExampleRoot = resolve(import.meta.dirname, "../../../examples/shop");
const sandboxRuntimePath = resolve(import.meta.dirname, "./sandbox-runtime.ts");

describe("Playable Sandbox", () => {
	it("builds schema-driven descriptor and valid interactive HTML with safe escaping", () => {
		const descriptor = buildSandboxDescriptor(shopExampleRoot);
		expect(descriptor.application).toBe("shop");
		expect(descriptor.modules.map((m) => m.name)).toEqual(["reports", "shop"]);
		const placeOrder = descriptor.modules
			.flatMap((m) => m.operations)
			.find((o) => o.address === "shop.placeOrder");
		expect(placeOrder?.requestSchema?.kind).toBe("object");
		expect(placeOrder?.errors.map((e) => e.kind)).toContain(
			"insufficientStock",
		);
		expect(descriptor.domainRules.some((r) => r.name === "cancellable")).toBe(
			true,
		);

		const html = renderSandboxHtml(descriptor);
		expect(html).toContain("<!doctype html>");
		expect(html).toContain("shop.placeOrder");
		expect(html).not.toContain(":root {\n\t--background:");
		const script = html.match(/<script>([\s\S]*?)<\/script>/u)?.[1];
		expect(script).toBeDefined();
		expect(() => new Function(script ?? "")).not.toThrow();

		const xssHtml = renderSandboxHtml(
			{
				...descriptor,
				application: "shop</script><script>alert(1)</script>",
			},
			{ standalone: true },
		);
		expect(xssHtml).toContain(":root {");
		expect(xssHtml).not.toContain("</script><script>alert(1)");
		expect(xssHtml).toContain("\\u003c/script\\u003e");
	}, 30_000);

	it("executes live commands, rollbacks, outbox jobs, port events, clock travel, state snapshots, Vitest export, and reset over HTTP", () => {
		// Run inside Bun with cwd=examples/shop so app tsconfig path aliases resolve identically to `telos sandbox`.
		const script = `
import { createSandboxRuntime } from ${JSON.stringify(sandboxRuntimePath)};

const runtime = await createSandboxRuntime(".");
async function post(path, body) {
	const res = await runtime.fetch(new Request("http://sandbox.local" + path, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	}));
	if (res.status !== 200) throw new Error(path + " returned " + res.status);
	return res.json();
}
try {
	const page = await runtime.fetch(new Request("http://sandbox.local/"));
	const pageText = await page.text();
	const created = await post("/__sandbox/api/invoke", {
		address: "shop.createProduct",
		input: { sku: "apple", name: "Apple", priceCents: 250, stock: 2 },
	});
	const failedOrder = await post("/__sandbox/api/invoke", {
		address: "shop.placeOrder",
		input: {
			checkoutId: "00000000-0000-4000-8000-000000000010",
			customerEmail: "edge@example.com",
			lines: [{ productId: created.value.id, quantity: 5 }],
		},
	});
	const placed = await post("/__sandbox/api/invoke", {
		address: "shop.placeOrder",
		input: {
			checkoutId: "00000000-0000-4000-8000-000000000011",
			customerEmail: "buyer@example.com",
			lines: [{ productId: created.value.id, quantity: 2 }],
		},
	});
	const drained = await post("/__sandbox/api/jobs/drain", {});
	const afterClock = await post("/__sandbox/api/clock/advance", { duration: "1d" });
	const cancelled = await post("/__sandbox/api/invoke", {
		address: "shop.cancelOrder",
		input: { id: placed.value.id },
	});
	const resetSnap = await post("/__sandbox/api/reset", {});
	console.log(JSON.stringify({
		pageStatus: page.status,
		hasHtml: pageText.includes("<!doctype html>"),
		createdOk: created.ok,
		createdSku: created.value?.sku,
		productsAfterCreate: created.snapshot.state.find((s) => s.address === "shop.listProducts")?.value?.products?.length,
		failedOk: failedOrder.ok,
		failedCode: failedOrder.error?.code,
		failedTxStatus: failedOrder.steps[0]?.children?.find((c) => c.kind === "transaction")?.status,
		failedPendingJobs: failedOrder.snapshot.jobs.pending,
		placedOk: placed.ok,
		placedTotal: placed.value?.totalCents,
		placedPendingJobs: placed.snapshot.jobs.pending,
		summaryAfterPlace: placed.snapshot.state.find((s) => s.address === "reports.salesSummary")?.value,
		drainedCount: drained.drained,
		drainedPendingJobs: drained.snapshot.jobs.pending,
		drainedPorts: drained.snapshot.ports,
		clockAfterAdvance: afterClock.clock,
		summaryAfterCancel: cancelled.snapshot.state.find((s) => s.address === "reports.salesSummary")?.value,
		generatedTest: cancelled.snapshot.generatedTest,
		resetClock: resetSnap.clock,
		resetTimelineLen: resetSnap.timeline.length,
		resetProductsLen: resetSnap.state.find((s) => s.address === "shop.listProducts")?.value?.products?.length,
	}));
} finally {
	await runtime.dispose();
}
`;
		const output = execFileSync("bun", ["-e", script], {
			cwd: shopExampleRoot,
			encoding: "utf8",
		});
		const data = JSON.parse(output.trim()) as {
			pageStatus: number;
			hasHtml: boolean;
			createdOk: boolean;
			createdSku: string;
			productsAfterCreate: number;
			failedOk: boolean;
			failedCode: string;
			failedTxStatus: string;
			failedPendingJobs: number;
			placedOk: boolean;
			placedTotal: number;
			placedPendingJobs: number;
			summaryAfterPlace: Record<string, number>;
			drainedCount: number;
			drainedPendingJobs: number;
			drainedPorts: { port: string; method: string; status: string }[];
			clockAfterAdvance: string;
			summaryAfterCancel: Record<string, number>;
			generatedTest: string;
			resetClock: string;
			resetTimelineLen: number;
			resetProductsLen: number;
		};

		expect(data.pageStatus).toBe(200);
		expect(data.hasHtml).toBe(true);
		expect(data.createdOk).toBe(true);
		expect(data.createdSku).toBe("apple");
		expect(data.productsAfterCreate).toBe(1);
		expect(data.failedOk).toBe(false);
		expect(data.failedCode).toBe("insufficientStock");
		expect(data.failedTxStatus).toBe("rolled_back");
		expect(data.failedPendingJobs).toBe(0);
		expect(data.placedOk).toBe(true);
		expect(data.placedTotal).toBe(500);
		expect(data.placedPendingJobs).toBe(1);
		expect(data.summaryAfterPlace).toEqual({
			placedOrders: 1,
			cancelledOrders: 0,
			revenueCents: 500,
		});
		expect(data.drainedCount).toBe(1);
		expect(data.drainedPendingJobs).toBe(0);
		expect(data.drainedPorts).toContainEqual(
			expect.objectContaining({
				port: "Notifications",
				method: "notify",
				status: "ok",
			}),
		);
		expect(data.clockAfterAdvance).toBe("2026-01-02T00:00:00.000Z");
		expect(data.summaryAfterCancel).toEqual({
			placedOrders: 0,
			cancelledOrders: 1,
			revenueCents: 0,
		});
		expect(data.generatedTest).toContain("useTestApp()");
		expect(data.generatedTest).toContain("shop.createProduct(");
		expect(data.generatedTest).toContain("insufficientStock");
		expect(data.generatedTest).toContain("app.jobs.drain()");
		expect(data.generatedTest).toContain('app.clock.advance("1d")');
		expect(data.generatedTest).toContain("shop.cancelOrder(");
		expect(data.resetClock).toBe("2026-01-01T00:00:00.000Z");
		expect(data.resetTimelineLen).toBe(0);
		expect(data.resetProductsLen).toBe(0);
	}, 60_000);
});
