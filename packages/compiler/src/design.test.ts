import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { compileApplication } from "./compile.ts";
import { compileDesign } from "./design.ts";
import { generate } from "./generate.ts";

const shopExampleRoot = resolve(import.meta.dirname, "../../../examples/shop");
const notesExampleRoot = resolve(
	import.meta.dirname,
	"../../../examples/notes",
);
const consoleExampleRoot = resolve(
	import.meta.dirname,
	"../../../cloud/console",
);

function copyShopWorkspace(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cpSync(shopExampleRoot, dir, {
		recursive: true,
		filter: (src) =>
			!src.includes("/node_modules") &&
			!src.includes("/.telos") &&
			!src.includes("/web/dist"),
	});
	// Link workspace node_modules so TypeScript resolves telos, zod, drizzle-orm, vitest.
	const srcNodeModules = join(shopExampleRoot, "node_modules");
	if (existsSync(srcNodeModules)) {
		symlinkSync(srcNodeModules, join(dir, "node_modules"), "dir");
	}
	const tsconfigPath = join(dir, "tsconfig.json");
	if (existsSync(tsconfigPath)) {
		writeFileSync(
			tsconfigPath,
			readFileSync(tsconfigPath, "utf8").replace(
				"../../tsconfig.base.json",
				resolve(shopExampleRoot, "../../tsconfig.base.json"),
			),
		);
	}
	return dir;
}

describe("compileDesign on existing apps", () => {
	it("succeeds on examples/shop and examples/notes with all implementations ok", () => {
		const shop = compileDesign(shopExampleRoot);
		expect(shop.manifest.app.name).toBe("shop");
		expect(shop.endpoints.every((ep) => ep.implementation === "ok")).toBe(true);
		expect(shop.ports.every((p) => p.implementation === "ok")).toBe(true);
		expect(shop.compatibility).toEqual([]);

		const notes = compileDesign(notesExampleRoot);
		expect(notes.manifest.app.name).toBe("notes");
		expect(notes.endpoints.every((ep) => ep.implementation === "ok")).toBe(
			true,
		);
	}, 30_000);

	it("succeeds on cloud/console without requiring filename conventions", () => {
		if (!existsSync(join(consoleExampleRoot, "telos.app.ts"))) return;
		const result = compileDesign(consoleExampleRoot);
		expect(result.manifest.app.name).toBe("console");
		expect(result.endpoints.length).toBeGreaterThan(0);
	}, 30_000);
});

describe("Milestone 1 Fixture 1: shop checkout refactor lifecycle", () => {
	const workspace = copyShopWorkspace("telos-design-shop-");
	afterAll(() => rmSync(workspace, { recursive: true, force: true }));

	it("supports upfront stubs, isolated design refactoring with broken implementation, and full restoration", () => {
		// Step 1: Anchor explicit contracts on checkout endpoints, add dependsOn, and add a *.behavior.test.ts spec.
		writeFileSync(
			join(workspace, "reports/reports.module.ts"),
			readFileSync(join(workspace, "reports/reports.module.ts"), "utf8")
				.replace(
					'import { defineModule } from "telos/module";',
					'import { defineModule } from "telos/module";\nimport shop from "~shop/shop.module.ts";',
				)
				.replace('name: "reports",', 'name: "reports",\n\tdependsOn: [shop],'),
		);

		writeFileSync(
			join(workspace, "shop/features/placeOrder/placeOrder.api.ts"),
			`import { api, type } from "telos/api";
import type { Order } from "~shop/domain/order.ts";
import { handlePlaceOrder } from "./placeOrder.handler.ts";
import { placeOrderInput } from "./placeOrder.schema.ts";

export const placeOrder = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/orders",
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

		writeFileSync(
			join(workspace, "shop/features/getOrder/getOrder.api.ts"),
			`import { api, fail, ok, type } from "telos/api";
import { orderRepository } from "~shop/database/repositories/orders.repository.ts";
import type { Order } from "~shop/domain/order.ts";

export const getOrder = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/orders/:id",
		errors: { orderNotFound: 404 },
		input: type<{ id: string }>(),
		output: type<Order>(),
	},
	async (input: { id: string }) => {
		const order = await orderRepository.withLines(input.id);
		return order ? ok(order) : fail("orderNotFound");
	},
);
`,
		);

		writeFileSync(
			join(workspace, "shop/features/announceOrder/announceOrder.api.ts"),
			`import { api, type } from "telos/api";
import {
	notifications,
	type ShopEvent,
} from "~shop/ports/notifications/notifications.port.ts";

export const announceOrder = api(
	{
		mode: "command",
		background: { mode: "required", maxAttempts: 8 },
		input: type<{ event: ShopEvent }>(),
		output: type<void>(),
	},
	async (input: { event: ShopEvent }) => {
		await notifications.notify(input.event);
	},
);
`,
		);

		const behaviorTestPath = join(
			workspace,
			"shop/testing/order-lifecycle.behavior.test.ts",
		);
		writeFileSync(
			behaviorTestPath,
			`import { failureOf } from "telos/api";
import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { reports, shop } from "~telos/clients";

useTestApp();

it("typechecks the order lifecycle against generated design clients", async () => {
	const order = await shop.placeOrder({
		checkoutId: "00000000-0000-4000-8000-000000000001",
		customerEmail: "a@example.com",
		lines: [{ productId: "00000000-0000-4000-8000-000000000002", quantity: 1 }],
	});
	expect(order.totalCents).toBeGreaterThanOrEqual(0);
	const summary = await reports.salesSummary();
	expect(summary.placedOrders).toBeGreaterThanOrEqual(0);
	// announceOrder must stay enqueue-only in design clients:
	await shop.announceOrder.enqueue({
		event: { kind: "orderPlaced", orderId: order.id, totalCents: order.totalCents },
	});
	const maybeFailure = failureOf(shop.placeOrder, new Error("x"));
	if (maybeFailure?.code === "insufficientStock") {
		expect(maybeFailure.status).toBe(409);
	}
});
`,
		);

		// Baseline with anchored contracts compiles cleanly in both full and design modes.
		expect(compileApplication(workspace).app.name).toBe("shop");
		const initialDesign = compileDesign(workspace);
		expect(initialDesign.behaviorTests).toEqual([
			"shop/testing/order-lifecycle.behavior.test.ts",
		]);
		expect(
			initialDesign.endpoints.every((ep) => ep.implementation === "ok"),
		).toBe(true);

		// Step 2: Domain Agent refactors domain model (adds branded OrderId + currency field, new error, new unimplemented endpoint)
		// AND we deliberately break placeOrder.handler.ts (deleted!), orders.repository.ts (type drift!), and notifications.webhook.ts (syntax error!).
		const originalOrderTs = readFileSync(
			join(workspace, "shop/domain/order.ts"),
			"utf8",
		);
		writeFileSync(
			join(workspace, "shop/domain/order.ts"),
			originalOrderTs
				.replace(
					'export type OrderStatus = "placed" | "cancelled";',
					'export type OrderId = string & { readonly __brand: "OrderId" };\nexport type Currency = "USD" | "EUR";\nexport type OrderStatus = "placed" | "cancelled";',
				)
				.replace(
					"\treadonly id: string;",
					"\treadonly id: OrderId;\n\treadonly currency: Currency;",
				),
		);

		writeFileSync(
			join(workspace, "shop/features/placeOrder/placeOrder.api.ts"),
			`import { api, type } from "telos/api";
import type { Order } from "~shop/domain/order.ts";
import { handlePlaceOrder } from "./placeOrder.handler.ts";
import { placeOrderInput } from "./placeOrder.schema.ts";

export const placeOrder = api(
	{
		mode: "command",
		expose: true,
		method: "POST",
		path: "/orders",
		errors: {
			idempotencyConflict: 409,
			emptyOrder: 422,
			invalidQuantity: 422,
			unknownProduct: 404,
			insufficientStock: 409,
			customerSuspended: 403,
		},
		input: placeOrderInput,
		output: type<Order>(),
	},
	handlePlaceOrder,
);
`,
		);

		// Brand-new upfront endpoint with unimplemented() and array-form domain errors.
		mkdirSync(join(workspace, "shop/features/applyCoupon"), {
			recursive: true,
		});
		writeFileSync(
			join(workspace, "shop/features/applyCoupon/applyCoupon.api.ts"),
			`import { api, type, unimplemented } from "telos/api";
import type { Order, OrderId } from "~shop/domain/order.ts";

export const applyCoupon = api(
	{
		mode: "command",
		input: type<{ orderId: OrderId; code: string }>(),
		output: type<Order>(),
		errors: ["invalidCoupon", "couponExpired"],
	},
	unimplemented("coupon discount rules"),
);
`,
		);
		const originalShopModule = readFileSync(
			join(workspace, "shop/shop.module.ts"),
			"utf8",
		);
		writeFileSync(
			join(workspace, "shop/shop.module.ts"),
			originalShopModule
				.replace(
					'import { announceOrder } from "./features/announceOrder/announceOrder.api.ts";',
					'import { announceOrder } from "./features/announceOrder/announceOrder.api.ts";\nimport { applyCoupon } from "./features/applyCoupon/applyCoupon.api.ts";',
				)
				.replace("\t\tannounceOrder,", "\t\tannounceOrder,\n\t\tapplyCoupon,"),
		);

		// Update behavior test to exercise the NEW currency field, NEW customerSuspended error, AND NEW unimplemented applyCoupon endpoint!
		writeFileSync(
			behaviorTestPath,
			`import { failureOf } from "telos/api";
import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { reports, shop } from "~telos/clients";

useTestApp();

it("typechecks the refactored checkout contract and new upfront coupon operation", async () => {
	const order = await shop.placeOrder({
		checkoutId: "00000000-0000-4000-8000-000000000001",
		customerEmail: "a@example.com",
		lines: [{ productId: "00000000-0000-4000-8000-000000000002", quantity: 1 }],
	});
	const currency: "USD" | "EUR" = order.currency;
	expect(currency).toBe("USD");
	const discounted = await shop.applyCoupon({ orderId: order.id, code: "SAVE10" });
	expect(discounted.currency).toBe("USD");
	const summary = await reports.salesSummary();
	expect(summary.placedOrders).toBeGreaterThanOrEqual(0);
	await shop.announceOrder.enqueue({
		event: { kind: "orderPlaced", orderId: order.id, totalCents: order.totalCents },
	});
	const placeErr = failureOf(shop.placeOrder, new Error("x"));
	if (placeErr?.code === "customerSuspended") expect(placeErr.status).toBe(403);
	const couponErr = failureOf(shop.applyCoupon, new Error("x"));
	if (couponErr?.code === "couponExpired") expect(couponErr.code).toBe("couponExpired");
});
`,
		);

		// Deliberately break implementation files:
		// 1. Delete placeOrder.handler.ts while placeOrder.api.ts still imports it!
		const savedPlaceOrderHandler = readFileSync(
			join(workspace, "shop/features/placeOrder/placeOrder.handler.ts"),
			"utf8",
		);
		rmSync(join(workspace, "shop/features/placeOrder/placeOrder.handler.ts"));
		// 2. Introduce a syntax error in notifications.webhook.ts!
		const savedWebhook = readFileSync(
			join(workspace, "shop/ports/notifications/notifications.webhook.ts"),
			"utf8",
		);
		writeFileSync(
			join(workspace, "shop/ports/notifications/notifications.webhook.ts"),
			"export class WebhookNotifier { broken syntax {{{;\n",
		);
		// 3. orders.repository.ts is untouched so it now fails to satisfy OrderSummary.currency (closure drift!).

		// Design check MUST succeed despite deleted handler, syntax-broken adapter, and broken repository!
		const refactoredDesign = compileDesign(workspace);
		expect(refactoredDesign.manifest.app.name).toBe("shop");

		// Verify generated design clients keep announceOrder enqueue-only.
		const designClients = Object.entries(refactoredDesign.generated).find(
			([file]) => file.endsWith("clients.ts"),
		)?.[1];
		expect(designClients).toContain("announceOrder: ModuleClient<");
		expect(designClients).toContain(', "required">');

		// Verify work queue distinguishes unimplemented, uncheckable, and closure-drifted items!
		const byAddress = new Map(
			refactoredDesign.endpoints.map((ep) => [ep.address, ep]),
		);
		expect(byAddress.get("shop.applyCoupon")).toMatchObject({
			declaration: "unimplemented",
			implementation: "unimplemented",
		});
		expect(byAddress.get("shop.placeOrder")).toMatchObject({
			declaration: "defined",
			implementation: "uncheckable",
		});
		expect(byAddress.get("shop.getOrder")).toMatchObject({
			declaration: "defined",
			implementation: "drifted",
		});
		expect(
			byAddress
				.get("shop.getOrder")
				?.diagnostics.some((d) => d.file?.includes("orders.repository.ts")),
		).toBe(true);
		expect(
			refactoredDesign.ports.find((p) => p.name === "Notifications"),
		).toMatchObject({
			declaration: "defined",
			implementation: "uncheckable",
		});

		// Full build MUST reject the incomplete/broken implementation.
		expect(() => compileApplication(workspace)).toThrow();

		// Negative design check: a misspelled path parameter MUST still fail design checking!
		const getOrderBeforeTypo = readFileSync(
			join(workspace, "shop/features/getOrder/getOrder.api.ts"),
			"utf8",
		);
		writeFileSync(
			join(workspace, "shop/features/getOrder/getOrder.api.ts"),
			getOrderBeforeTypo.replace(
				'path: "/orders/:id"',
				'path: "/orders/:wrongId"',
			),
		);
		expect(() => compileDesign(workspace)).toThrow(/path param "wrongId"/u);
		writeFileSync(
			join(workspace, "shop/features/getOrder/getOrder.api.ts"),
			getOrderBeforeTypo,
		);

		// Step 3: Implementation Agent restores files to satisfy the refactored contracts.
		writeFileSync(
			join(workspace, "shop/ports/notifications/notifications.webhook.ts"),
			savedWebhook,
		);
		writeFileSync(join(workspace, "shop/domain/order.ts"), originalOrderTs);
		writeFileSync(
			join(workspace, "shop/features/placeOrder/placeOrder.handler.ts"),
			savedPlaceOrderHandler,
		);
		writeFileSync(
			join(workspace, "shop/features/placeOrder/placeOrder.api.ts"),
			readFileSync(
				join(workspace, "shop/features/placeOrder/placeOrder.api.ts"),
				"utf8",
			).replace("\t\t\tcustomerSuspended: 403,\n", ""),
		);
		writeFileSync(
			join(workspace, "shop/features/applyCoupon/applyCoupon.api.ts"),
			`import { api, fail, ok, type } from "telos/api";
import { orderRepository } from "~shop/database/repositories/orders.repository.ts";
import type { Order } from "~shop/domain/order.ts";

export const applyCoupon = api(
	{
		mode: "command",
		input: type<{ orderId: string; code: string }>(),
		output: type<Order>(),
		errors: ["invalidCoupon", "couponExpired"],
	},
	async (input) => {
		if (input.code === "EXPIRED") return fail("couponExpired");
		const order = await orderRepository.withLines(input.orderId);
		if (!order) return fail("invalidCoupon");
		return ok(order);
	},
);
`,
		);
		writeFileSync(
			behaviorTestPath,
			`import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { shop } from "~telos/clients";

useTestApp();

it("typechecks restored behavior spec", async () => {
	const order = await shop.placeOrder({
		checkoutId: "00000000-0000-4000-8000-000000000001",
		customerEmail: "a@example.com",
		lines: [{ productId: "00000000-0000-4000-8000-000000000002", quantity: 1 }],
	});
	const updated = await shop.applyCoupon({ orderId: order.id, code: "SAVE10" });
	expect(updated.id).toBe(order.id);
});
`,
		);

		const restoredDesign = compileDesign(workspace);
		expect(
			restoredDesign.endpoints.every((ep) => ep.implementation === "ok"),
		).toBe(true);
		expect(restoredDesign.ports.every((p) => p.implementation === "ok")).toBe(
			true,
		);
		const generated = generate(workspace);
		expect(
			generated.manifest.apis.some((ep) => ep.address === "shop.applyCoupon"),
		).toBe(true);
	}, 60_000);

	it("enforces module dependsOn boundaries during full compilation", () => {
		// Remove shop from reports.dependsOn while reports.salesSummary still calls shop.listOrders.
		const reportsModPath = join(workspace, "reports/reports.module.ts");
		const saved = readFileSync(reportsModPath, "utf8");
		writeFileSync(
			reportsModPath,
			saved.replace("dependsOn: [shop],", "dependsOn: [],"),
		);
		try {
			expect(() => compileApplication(workspace)).toThrow(
				/TELOS_MODULE_DEPENDENCY|not listed in its dependsOn/u,
			);
		} finally {
			writeFileSync(reportsModPath, saved);
		}
	}, 30_000);
});

describe("Milestone 1 Fixture 2: durable job evolution & moving announceOrder", () => {
	const workspace = copyShopWorkspace("telos-design-jobs-");
	afterAll(() => rmSync(workspace, { recursive: true, force: true }));

	it("preserves jobFingerprint across in-place error/retry edits and flags moving a queued command", async () => {
		// 1. Compile shop.announceOrder with array-form errors, then upgrade in-place to status table + higher maxAttempts.
		const announcePath = join(
			workspace,
			"shop/features/announceOrder/announceOrder.api.ts",
		);
		writeFileSync(
			announcePath,
			`import { api, fail, ok, type } from "telos/api";
import {
	notifications,
	type ShopEvent,
} from "~shop/ports/notifications/notifications.port.ts";

export const announceOrder = api(
	{
		mode: "command",
		background: { mode: "required", maxAttempts: 5 },
		input: type<{ event: ShopEvent }>(),
		output: type<void>(),
		errors: ["deliveryFailed"],
	},
	async (input: { event: ShopEvent }) => {
		if (!input.event.orderId) return fail("deliveryFailed");
		await notifications.notify(input.event);
		return ok(undefined);
	},
);
`,
		);
		const v1Manifest = compileApplication(workspace);
		const v1Contract = v1Manifest.apis.find(
			(ep) => ep.address === "shop.announceOrder",
		);
		expect(v1Contract?.jobFingerprint).toMatch(/^[0-9a-f]{64}$/u);

		// Upgrade errors array -> status map and bump maxAttempts.
		writeFileSync(
			announcePath,
			readFileSync(announcePath, "utf8")
				.replace("maxAttempts: 5", "maxAttempts: 12")
				.replace(
					'errors: ["deliveryFailed"]',
					"errors: { deliveryFailed: 502 }",
				),
		);
		const v2Manifest = compileApplication(workspace);
		const v2Contract = v2Manifest.apis.find(
			(ep) => ep.address === "shop.announceOrder",
		);
		// Contract fingerprint changed (maxAttempts/errors), but request-only jobFingerprint is stable!
		expect(v2Contract?.fingerprint).not.toBe(v1Contract?.fingerprint);
		expect(v2Contract?.jobFingerprint).toBe(v1Contract?.jobFingerprint);

		// Changing the request wire shape MUST change jobFingerprint so workers reject incompatible payloads.
		writeFileSync(
			announcePath,
			readFileSync(announcePath, "utf8")
				.replace(
					"input: type<{ event: ShopEvent }>()",
					"input: type<{ event: ShopEvent; priority: number }>()",
				)
				.replace(
					"async (input: { event: ShopEvent }) => {",
					"async (input: { event: ShopEvent; priority: number }) => {",
				),
		);
		const v3Contract = compileDesign(workspace).manifest.apis.find(
			(ep) => ep.address === "shop.announceOrder",
		);
		expect(v3Contract?.jobFingerprint).not.toBe(v1Contract?.jobFingerprint);

		// 2. Now move shop.announceOrder -> notifications.announceOrder while telos.catalog.json baseline still has shop.announceOrder!
		mkdirSync(join(workspace, "notifications/features/announceOrder"), {
			recursive: true,
		});
		writeFileSync(
			join(
				workspace,
				"notifications/features/announceOrder/announceOrder.api.ts",
			),
			`import { api, type, unimplemented } from "telos/api";
import type { ShopEvent } from "~shop/ports/notifications/notifications.port.ts";

export const announceOrder = api(
	{
		mode: "command",
		background: { mode: "required", maxAttempts: 8 },
		input: type<{ event: ShopEvent }>(),
		output: type<void>(),
	},
	unimplemented("moved announcement worker"),
);
`,
		);
		writeFileSync(
			join(workspace, "notifications/notifications.module.ts"),
			`import { defineModule } from "telos/module";
import { announceOrder } from "./features/announceOrder/announceOrder.api.ts";

export default defineModule({
	name: "notifications",
	endpoints: { announceOrder },
});
`,
		);
		writeFileSync(
			join(workspace, "shop/shop.module.ts"),
			readFileSync(join(workspace, "shop/shop.module.ts"), "utf8")
				.replace(
					'import { announceOrder } from "./features/announceOrder/announceOrder.api.ts";\n',
					"",
				)
				.replace("\t\tannounceOrder,\n", ""),
		);
		writeFileSync(
			join(workspace, "telos.app.ts"),
			`import { defineApplication } from "telos/app";
import notifications from "./notifications/notifications.module.ts";
import reports from "./reports/reports.module.ts";
import shop from "./shop/shop.module.ts";
import { shopWeb } from "./web/shop.web.ts";

export default defineApplication({
	name: "shop",
	modules: [notifications, reports, shop],
	webApps: [shopWeb],
});
`,
		);

		// Design check must flag the breaking move against the committed telos.catalog.json baseline!
		const movedDesign = compileDesign(workspace);
		expect(movedDesign.compatibility).toContainEqual(
			expect.objectContaining({
				kind: "removed_background_operation",
				severity: "breaking",
				address: "shop.announceOrder",
				movedTo: "notifications.announceOrder",
			}),
		);
		const movedEndpoint = movedDesign.endpoints.find(
			(ep) => ep.address === "notifications.announceOrder",
		);
		expect(movedEndpoint).toMatchObject({
			declaration: "unimplemented",
			implementation: "unimplemented",
		});
	}, 30_000);
});
