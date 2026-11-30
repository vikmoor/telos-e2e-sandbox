import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	loadStoryboardReport,
	renderStoryboardHtml,
	renderStoryboardMarkdown,
	type StoryboardReport,
	type StoryboardStep,
} from "./storyboard-view.ts";

const shopExampleRoot = resolve(import.meta.dirname, "../../../examples/shop");
const cliEntry = resolve(import.meta.dirname, "../../cli/src/bin/telos.ts");

function flattenSteps(steps: readonly StoryboardStep[]): StoryboardStep[] {
	const out: StoryboardStep[] = [];
	for (const s of steps) {
		out.push(s);
		out.push(...flattenSteps(s.children));
	}
	return out;
}

describe("Test-Driven Storyboards", () => {
	const outHtml = join(shopExampleRoot, ".telos/test/storyboard-test.html");
	afterAll(() => {
		rmSync(outHtml, { force: true });
	});

	it("records real Command -> Transaction -> Outbox -> Job -> Port -> Clock traces via `telos test --storyboard`", () => {
		const stdout = execFileSync(
			"bun",
			[
				cliEntry,
				"test",
				"--storyboard",
				"--out",
				".telos/test/storyboard-test.html",
				"shop/testing/order-lifecycle.test.ts",
				"shop/features/placeOrder/placeOrder.test.ts",
			],
			{ cwd: shopExampleRoot, encoding: "utf8" },
		);
		expect(stdout).toContain("wrote .telos/test/storyboard-test.html");
		expect(existsSync(outHtml)).toBe(true);

		const jsonPath = join(shopExampleRoot, ".telos/test/storyboard.json");
		expect(existsSync(jsonPath)).toBe(true);
		const report = JSON.parse(
			readFileSync(jsonPath, "utf8"),
		) as StoryboardReport;
		expect(report.application).toBe("shop");
		expect(report.scenarios.length).toBeGreaterThanOrEqual(8);

		// 1. Order lifecycle scenario: commands, cross-module query, rollback, clock jump, outbox!
		const lifecycle = report.scenarios.find((s) =>
			s.name.includes("takes an order from catalog to report"),
		);
		expect(lifecycle).toBeDefined();
		expect(lifecycle?.status).toBe("passed");
		const lifecycleAll = flattenSteps(lifecycle?.steps ?? []);

		// Cross-module call: reports.salesSummary -> shop.listOrders
		const salesSummary = lifecycle?.steps.find(
			(s) => s.kind === "query" && s.target === "reports.salesSummary",
		);
		expect(salesSummary?.children).toContainEqual(
			expect.objectContaining({
				kind: "query",
				target: "shop.listOrders",
				status: "ok",
			}),
		);

		// Atomic rollback on insufficientStock
		expect(lifecycleAll).toContainEqual(
			expect.objectContaining({
				kind: "transaction",
				target: "Shop",
				status: "rolled_back",
				error: expect.objectContaining({ code: "insufficientStock" }),
			}),
		);

		// Outbox enqueue inside committed transaction
		expect(lifecycleAll).toContainEqual(
			expect.objectContaining({
				kind: "enqueue",
				target: "shop.announceOrder",
				meta: expect.objectContaining({ via: "outbox" }),
			}),
		);

		// Clock jump recorded on timeline
		expect(lifecycleAll).toContainEqual(
			expect.objectContaining({
				kind: "clock",
				method: "advance",
				meta: expect.objectContaining({ delta: "1d" }),
			}),
		);

		// 2. placeOrder scenario with job drain -> Notifications port!
		const announce = report.scenarios.find((s) =>
			s.name.includes("reserves stock for every line"),
		);
		expect(announce).toBeDefined();
		const jobStep = announce?.steps.find(
			(s) => s.kind === "job" && s.target === "shop.announceOrder",
		);
		expect(jobStep).toBeDefined();
		expect(jobStep?.children).toContainEqual(
			expect.objectContaining({
				kind: "port",
				target: "Notifications",
				method: "notify",
				status: "ok",
			}),
		);

		// Repository steps captured underneath transactions
		const placeOrderAll = flattenSteps(announce?.steps ?? []);
		expect(placeOrderAll).toContainEqual(
			expect.objectContaining({
				kind: "repository",
				target: "Orders",
			}),
		);

		// 3. Markdown renderer produces readable traces
		const md = renderStoryboardMarkdown(report);
		expect(md).toContain("# Test Storyboards: shop");
		expect(md).toContain("OUTBOX");
		expect(md).toContain("ROLLED BACK");
		expect(md).toContain("Notifications.notify");

		// 4. HTML renderer produces valid embed-safe & standalone HTML with parseable JS and safe escaping
		const embedHtml = renderStoryboardHtml(report);
		expect(embedHtml).toContain("<!doctype html>");
		expect(embedHtml).not.toContain(":root {\n\t--background:");
		const script = embedHtml.match(/<script>([\s\S]*?)<\/script>/u)?.[1];
		expect(script).toBeDefined();
		expect(() => new Function(script ?? "")).not.toThrow();

		const xssHtml = renderStoryboardHtml(
			{
				...report,
				application: "shop</script><script>alert(1)</script>",
			},
			{ standalone: true },
		);
		expect(xssHtml).toContain(":root {");
		expect(xssHtml).not.toContain("</script><script>alert(1)");
		expect(xssHtml).toContain("\\u003c/script\\u003e");

		// 5. loadStoryboardReport handles missing directory gracefully
		const empty = loadStoryboardReport(
			join(shopExampleRoot, ".telos/test/nonexistent-dir"),
		);
		expect(empty.scenarios).toEqual([]);
	}, 60_000);
});
