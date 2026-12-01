import { execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	buildModel,
	diffModels,
	renderModelDiffMarkdown,
	renderModelMarkdown,
} from "./domain-model.ts";
import { renderModelHtml } from "./model-view.ts";

const shopExampleRoot = resolve(import.meta.dirname, "../../../examples/shop");
const consoleExampleRoot = resolve(
	import.meta.dirname,
	"../../../cloud/console",
);
const cliEntry = resolve(import.meta.dirname, "../../cli/src/bin/telos.ts");

function copyShopWorkspace(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cpSync(shopExampleRoot, dir, {
		recursive: true,
		filter: (src) =>
			!src.includes("/node_modules") &&
			!src.includes("/.telos") &&
			!src.includes("/web/dist"),
	});
	const srcNodeModules = join(shopExampleRoot, "node_modules");
	if (existsSync(srcNodeModules)) {
		symlinkSync(srcNodeModules, join(dir, "node_modules"), "dir");
	}
	const tsconfigPath = join(dir, "tsconfig.json");
	if (existsSync(tsconfigPath)) {
		const parsed = JSON.parse(readFileSync(tsconfigPath, "utf8")) as {
			extends?: string;
			compilerOptions?: Record<string, unknown>;
		};
		parsed.extends = resolve(shopExampleRoot, "../../tsconfig.base.json");
		parsed.compilerOptions = {
			...parsed.compilerOptions,
			typeRoots: [resolve(shopExampleRoot, "../../node_modules/@types")],
		};
		writeFileSync(tsconfigPath, `${JSON.stringify(parsed, null, "\t")}\n`);
	}
	return dir;
}

describe("Milestone 2: telos model extraction", () => {
	it("extracts modules, named types, Zod schemas, JSDoc, ports, domain rules, and unitOfWork spans from examples/shop", () => {
		const model = buildModel(shopExampleRoot);
		expect(model.application).toBe("shop");
		expect(model.modules.map((m) => m.name)).toEqual(["reports", "shop"]);

		const reports = model.modules.find((m) => m.name === "reports");
		expect(reports?.observedDependencies).toEqual(["shop"]);
		const salesSummary = reports?.endpoints.find(
			(e) => e.address === "reports.salesSummary",
		);
		expect(salesSummary?.observedFlows?.calls).toEqual(["shop.listOrders"]);
		expect(salesSummary?.description).toContain("Aggregates over the shop");

		const shop = model.modules.find((m) => m.name === "shop");
		const placeOrder = shop?.endpoints.find(
			(e) => e.address === "shop.placeOrder",
		);
		expect(placeOrder?.outputType).toBe("Order");
		expect(placeOrder?.description).toContain("Reserve stock");
		expect(placeOrder?.inputSchemaSource).toContain("z.email().max(254)");
		expect(placeOrder?.errors.map((e) => e.kind)).toEqual([
			"emptyOrder",
			"idempotencyConflict",
			"insufficientStock",
			"invalidQuantity",
			"unknownProduct",
		]);
		expect(placeOrder?.observedFlows?.unitOfWork).toEqual([
			{
				database: "Shop",
				repositories: ["Orders", "Products"],
				enqueues: ["shop.announceOrder"],
			},
		]);

		const cancelOrder = shop?.endpoints.find(
			(e) => e.address === "shop.cancelOrder",
		);
		expect(cancelOrder?.observedFlows?.unitOfWork).toEqual([
			{
				database: "Shop",
				repositories: ["Orders", "Products"],
				enqueues: ["shop.announceOrder"],
			},
		]);

		const announceOrder = shop?.endpoints.find(
			(e) => e.address === "shop.announceOrder",
		);
		expect(announceOrder?.observedFlows?.ports).toEqual(["Notifications"]);

		const notificationsPort = shop?.ports.find(
			(p) => p.name === "Notifications",
		);
		expect(notificationsPort?.interfaceType).toBe("Notifier");
		expect(notificationsPort?.methods).toEqual([
			{
				name: "notify",
				signature: "notify(event: ShopEvent): Promise<void>",
			},
		]);

		const cancellable = model.domain.find((s) => s.name === "cancellable");
		expect(cancellable).toMatchObject({
			kind: "function",
			module: "shop",
			description: "An order can be cancelled once.",
		});
		expect(cancellable?.bodyHash).toMatch(/^[0-9a-f]{12}$/u);

		const orderStatus = model.domain.find((s) => s.name === "OrderStatus");
		expect(orderStatus?.definition).toContain('"placed" | "cancelled"');

		// Transitive type closure captures ShopEvent from the port file too.
		expect(model.domain.some((s) => s.name === "ShopEvent")).toBe(true);
		// Layer 4 tracking captures endpoint handler source, domain rule reverse-usage, and method-level repository calls.
		expect(placeOrder?.handlerHash).toMatch(/^[0-9a-f]{12}$/u);
		expect(placeOrder?.handlerSource).toContain("db.unitOfWork");
		expect(placeOrder?.inputSchemaFile).toBe(
			"shop/features/placeOrder/placeOrder.schema.ts",
		);
		expect(placeOrder?.observedFlows?.domainSymbols).toEqual(
			expect.arrayContaining([
				"orderTotal",
				"validateLines",
				"validateQuantity",
			]),
		);
		expect(placeOrder?.observedFlows?.repositoryMethods).toContain(
			"Orders.create",
		);
		expect(placeOrder?.observedFlows?.repositoryMethods).not.toContain(
			"Orders.cancelIfPlaced",
		);
		expect(cancelOrder?.observedFlows?.repositoryMethods).toContain(
			"Orders.cancelIfPlaced",
		);
		const ordersRepo = model.infrastructure?.find((i) => i.name === "Orders");
		expect(ordersRepo?.methods?.map((m) => m.name)).toContain("cancelIfPlaced");
		expect(model.infrastructure?.some((i) => i.kind === "database")).toBe(true);

		const markdown = renderModelMarkdown(model);
		expect(markdown).toContain("# Domain Model: shop");
		expect(markdown).toContain("unitOfWork(Shop: repos=[Orders, Products]");
		expect(markdown).toContain("## Domain Vocabulary");
		expect(markdown).toContain("An order can be cancelled once.");
	}, 30_000);

	it("extracts transitive contract types on cloud/console", () => {
		if (!existsSync(join(consoleExampleRoot, "telos.app.ts"))) return;
		const model = buildModel(consoleExampleRoot);
		expect(model.application).toBe("console");
		expect(model.domain.length).toBeGreaterThan(0);
		expect(model.modules[0]?.endpoints.length).toBeGreaterThan(0);
	}, 60_000);
});

describe("Milestone 2: semantic model diff & mid-refactor resilience", () => {
	const workspace = copyShopWorkspace("telos-model-diff-");
	afterAll(() => rmSync(workspace, { recursive: true, force: true }));

	it("detects non-type semantic changes (union widening, rule body hash, Zod refinement, JSDoc, behavior tests) and works via telos diff --domain", () => {
		// Initialize a git repo so we can also test `telos diff --against HEAD --domain` end-to-end.
		execFileSync("git", ["init", "--quiet"], { cwd: workspace });
		execFileSync("git", ["config", "user.email", "test@example.com"], {
			cwd: workspace,
		});
		execFileSync("git", ["config", "user.name", "Test"], { cwd: workspace });
		writeFileSync(join(workspace, ".gitignore"), "node_modules\n.telos\n");
		execFileSync("git", ["add", "-A"], { cwd: workspace });
		execFileSync("git", ["commit", "-m", "baseline", "--quiet"], {
			cwd: workspace,
		});

		const before = buildModel(workspace);

		// 1. Widen OrderStatus union with "pending" AND change cancellable() rule body (signature unchanged!).
		const orderPath = join(workspace, "shop/domain/order.ts");
		writeFileSync(
			orderPath,
			readFileSync(orderPath, "utf8")
				.replace(
					'export type OrderStatus = "placed" | "cancelled";',
					'export type OrderStatus = "pending" | "placed" | "cancelled";',
				)
				.replace(
					'return order.status === "cancelled"',
					'return order.status !== "placed"',
				),
		);

		// 2. Tighten Zod refinement without changing the TS wire type (string -> string).
		const schemaPath = join(
			workspace,
			"shop/features/placeOrder/placeOrder.schema.ts",
		);
		writeFileSync(
			schemaPath,
			readFileSync(schemaPath, "utf8").replace(".max(254)", ".max(120)"),
		);

		// 3. Edit JSDoc behavioral intent on placeOrder declaration.
		const placeOrderApiPath = join(
			workspace,
			"shop/features/placeOrder/placeOrder.api.ts",
		);
		writeFileSync(
			placeOrderApiPath,
			readFileSync(placeOrderApiPath, "utf8").replace(
				"export const placeOrder = command(",
				"/** Reserve stock, enforce customer credit limit, and emit orderPlaced atomically. */\nexport const placeOrder = command(",
			),
		);

		// 4. Add a *.behavior.test.ts spec exercising shop.placeOrder and reports.salesSummary.
		writeFileSync(
			join(workspace, "shop/testing/checkout.behavior.test.ts"),
			`import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { reports, shop } from "~telos/clients";

useTestApp();

it("counts pending orders separately from cancelled orders", async () => {
	const order = await shop.placeOrder({
		checkoutId: "00000000-0000-4000-8000-000000000001",
		customerEmail: "a@example.com",
		lines: [{ productId: "00000000-0000-4000-8000-000000000002", quantity: 1 }],
	});
	expect(order.status).toBe("placed");
	const summary = await reports.salesSummary();
	expect(summary.placedOrders).toBeGreaterThanOrEqual(0);
});
`,
		);

		const after = buildModel(workspace);
		expect(after.behaviorTests).toEqual([
			{
				file: "shop/testing/checkout.behavior.test.ts",
				cases: [
					{
						name: "counts pending orders separately from cancelled orders",
						line: 7,
						endpoints: ["reports.salesSummary", "shop.placeOrder"],
					},
				],
			},
		]);

		const diff = diffModels(before, after, "HEAD");
		expect(diff.layers).toEqual({
			domain: 2,
			application: 2,
			boundaries: 0,
			infrastructure: 0,
		});
		expect(diff.changes).toContainEqual(
			expect.objectContaining({
				category: "domain",
				layer: "domain",
				target: "domain:OrderStatus",
				field: "definition",
			}),
		);
		expect(diff.changes).toContainEqual(
			expect.objectContaining({
				category: "domain",
				layer: "domain",
				target: "domain:cancellable",
				field: "bodyHash",
			}),
		);
		const cancellableDiff = diff.changes.find(
			(c) => c.target === "domain:cancellable" && c.field === "bodyHash",
		);
		expect(cancellableDiff?.before).toContain('order.status === "cancelled"');
		expect(cancellableDiff?.after).toContain('order.status !== "placed"');
		expect(cancellableDiff?.summary).not.toMatch(/[0-9a-f]{12}/u);
		expect(diff.changes).toContainEqual(
			expect.objectContaining({
				category: "endpoint",
				layer: "application",
				target: "shop.placeOrder",
				field: "inputSchemaSource",
			}),
		);
		expect(diff.changes).toContainEqual(
			expect.objectContaining({
				category: "endpoint",
				layer: "application",
				risk: "docs",
				target: "shop.placeOrder",
				field: "description",
			}),
		);
		expect(diff.changes).toContainEqual(
			expect.objectContaining({
				category: "behavior_test",
				layer: "verification",
				kind: "added",
			}),
		);
		expect(diff.implementationQueue).toContain("domain:OrderStatus");
		expect(diff.implementationQueue).toContain("domain:cancellable");
		expect(diff.implementationQueue).toContain("shop.placeOrder");

		const md = renderModelDiffMarkdown(diff);
		expect(md).toContain("# Domain Model Diff (vs HEAD)");
		expect(md).toContain("## Implementation Review Queue");

		// Verify interactive HTML renderer (both embed-safe and standalone with diff overlay + script escaping).
		const htmlEmbed = renderModelHtml(after, { diff });
		expect(htmlEmbed).toContain("<!doctype html>");
		expect(htmlEmbed).toContain("shop.placeOrder");
		expect(htmlEmbed).toContain("reports.salesSummary");
		expect(htmlEmbed).toContain("OrderStatus");
		expect(htmlEmbed).toContain("Diff Blast Radius");
		expect(htmlEmbed).not.toContain(":root {\n\t--background:");
		const embedScript = htmlEmbed.match(/<script>([\s\S]*?)<\/script>/u)?.[1];
		expect(embedScript).toBeDefined();
		expect(() => new Function(embedScript ?? "")).not.toThrow();

		const htmlStandalone = renderModelHtml(
			{
				...after,
				application: "shop</script><script>alert(1)</script>",
			},
			{ standalone: true },
		);
		expect(htmlStandalone).toContain(":root {");
		expect(htmlStandalone).not.toContain("</script><script>alert(1)");
		expect(htmlStandalone).toContain("\\u003c/script\\u003e");

		// Verify CLI `telos diff --against HEAD --domain --json` end-to-end against git HEAD!
		const cliJson = execFileSync(
			"bun",
			[cliEntry, "diff", "--against", "HEAD", "--domain", "--json"],
			{ cwd: workspace, encoding: "utf8" },
		);
		const parsed = JSON.parse(cliJson) as {
			fromRef: string;
			implementationQueue: string[];
		};
		expect(parsed.fromRef).toBe("HEAD");
		expect(parsed.implementationQueue).toContain("domain:cancellable");
		expect(parsed.implementationQueue).toContain("shop.placeOrder");

		// Verify CLI `telos diff --against HEAD --domain --html --out` writes standalone interactive HTML.
		const outHtml = join(workspace, ".telos/model.html");
		const cliHtmlOut = execFileSync(
			"bun",
			[
				cliEntry,
				"diff",
				"--against",
				"HEAD",
				"--domain",
				"--html",
				"--out",
				outHtml,
			],
			{ cwd: workspace, encoding: "utf8" },
		);
		expect(cliHtmlOut).toContain(".telos/model.html");
		const writtenHtml = readFileSync(outHtml, "utf8");
		expect(writtenHtml).toContain("<!doctype html>");
		expect(writtenHtml).toContain("shop.placeOrder");
		expect(writtenHtml).toContain("implementationQueue");

		// Verify buildModel stays resilient when an anchored endpoint's handler is deleted and an adapter has syntax errors!
		writeFileSync(
			placeOrderApiPath,
			`import { command, type } from "telos/api";
import type { Order } from "~shop/domain/order.ts";
import { handlePlaceOrder } from "./placeOrder.handler.ts";
import { placeOrderInput } from "./placeOrder.schema.ts";

/** Reserve stock, enforce customer credit limit, and emit orderPlaced atomically. */
export const placeOrder = command(
	{
		http: { method: "POST", path: "/orders" },
		errors: {
			idempotencyConflict: 409,
			emptyOrder: 422,
			invalidQuantity: 422,
			unknownProduct: 404,
			insufficientStock: 409,
		},
		input: placeOrderInput,
		output: type<Order>(),
	},
	handlePlaceOrder,
);
`,
		);
		rmSync(join(workspace, "shop/features/placeOrder/placeOrder.handler.ts"));
		writeFileSync(
			join(workspace, "shop/ports/notifications/notifications.webhook.ts"),
			"export class WebhookNotifier { broken {{{;\n",
		);

		const brokenModel = buildModel(workspace);
		const brokenShop = brokenModel.modules.find((m) => m.name === "shop");
		const brokenPlaceOrder = brokenShop?.endpoints.find(
			(e) => e.address === "shop.placeOrder",
		);
		expect(brokenPlaceOrder?.outputType).toBe("Order");
		expect(brokenPlaceOrder?.inputSchemaSource).toContain(".max(120)");
		expect(brokenPlaceOrder?.implementation).toBe("uncheckable");
		expect(
			brokenShop?.ports.find((p) => p.name === "Notifications")?.implementation,
		).toBe("uncheckable");
	}, 60_000);
});
